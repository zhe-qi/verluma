import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { beforeAll, expect } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  ApprovalDefinitionSchema,
  DeleteApprovalDraftSchema,
  PublishApprovalSchema,
  SaveApprovalDraftSchema,
  SetApprovalActiveSchema,
} from '@verluma/contract'
import { approvalDefinitions, auditLogs, users } from '@verluma/db/schema'

import { ApprovalBusinessAdapters } from './ports.ts'
import { getDefinition, listVersions } from './queries.ts'
import { deleteDraft, publish, saveDraft, setActive } from './service.ts'

const max = 2_147_483_647
const position = { x: 0, y: 0 }
const draft = SaveApprovalDraftSchema.parse({
  key: `revision.${randomUUID()}`,
  businessType: 'revision.test',
  name: '修订号测试',
  expectedRevision: 0,
  graph: {
    version: 3,
    steps: [
      { id: 'start', title: '', position, config: { kind: 'start' } },
      {
        id: 'review',
        title: '复核',
        position,
        config: { kind: 'approval', role: randomUUID(), assignment: { kind: 'role' }, quorum: 1 },
      },
      { id: 'ok', title: '', position, config: { kind: 'end', result: 'approved' } },
      { id: 'no', title: '', position, config: { kind: 'end', result: 'rejected' } },
    ],
    transitions: [
      { source: 'start', target: 'review', outcome: 'next' },
      { source: 'review', target: 'ok', outcome: 'approve' },
      { source: 'review', target: 'no', outcome: 'reject' },
    ],
  },
})

it('审批定义输入和输出只接受 int4 修订号，零仅用于新建草稿', () => {
  const save = SaveApprovalDraftSchema.shape.expectedRevision
  assert.isTrue(save.safeParse(0).success)
  for (const schema of [
    save,
    DeleteApprovalDraftSchema.shape.expectedRevision,
    PublishApprovalSchema.shape.expectedRevision,
    SetApprovalActiveSchema.shape.expectedRevision,
    ApprovalDefinitionSchema.shape.revision,
  ]) {
    assert.isFalse(schema.safeParse(-1).success)
    assert.strictEqual(schema.safeParse(0).success, schema === save)
    assert.isTrue(schema.safeParse(max).success)
    assert.isFalse(schema.safeParse(max + 1).success)
  }
})

const checkRevisions = Effect.gen(function* () {
  const db = yield* DbService
  const owner = randomUUID()
  const viewer = randomUUID()
  yield* db.use((d) =>
    d.insert(users).values([
      { id: owner, username: owner, name: '审批设计者', isSuperAdmin: true },
      { id: viewer, username: viewer, name: '普通用户' },
    ]),
  )
  const designer = yield* loadPrincipalFromDb(owner)
  const outsider = yield* loadPrincipalFromDb(viewer)
  assert.isOk(designer)
  assert.isOk(outsider)
  const asDesigner = Effect.provideService(CurrentActor, designer)
  const { id, revision } = yield* saveDraft(draft).pipe(asDesigner)
  const save = (expectedRevision: number) => saveDraft({ ...draft, id, expectedRevision })
  const audits = db.use((d) =>
    d.select().from(auditLogs).where(eq(auditLogs.resourceId, id)).orderBy(auditLogs.id),
  )
  assert.strictEqual(revision, 1)
  assert.strictEqual((yield* Effect.flip(save(0).pipe(asDesigner))).code, 'UNPROCESSABLE_ENTITY')
  const denied = yield* Effect.flip(save(max).pipe(Effect.provideService(CurrentActor, outsider)))
  assert.strictEqual(denied.code, 'FORBIDDEN')
  for (const expectedRevision of [2, max - 1, max]) {
    const stale = yield* Effect.flip(save(expectedRevision).pipe(asDesigner))
    assert.strictEqual(stale.code, 'CONFLICT')
    assert.strictEqual(stale.status, 409)
    assert.strictEqual(
      (yield* Effect.flip(deleteDraft({ id, expectedRevision }).pipe(asDesigner))).code,
      'CONFLICT',
    )
  }
  assert.strictEqual((yield* getDefinition({ id })).revision, 1)
  assert.lengthOf(yield* audits, 1)

  yield* db.use((d) =>
    d
      .update(approvalDefinitions)
      .set({ revision: max - 1 })
      .where(eq(approvalDefinitions.id, id)),
  )
  const last = yield* save(max - 1).pipe(asDesigner)
  assert.strictEqual(ApprovalDefinitionSchema.parse(last).revision, max)
  const limit = { id, expectedRevision: max }
  const before = yield* audits
  const stale = yield* Effect.flip(save(max - 1).pipe(asDesigner))
  assert.strictEqual(stale.code, 'CONFLICT')
  assert.notInclude(stale.message, '已达上限')
  for (const operation of [
    Effect.asVoid(save(max)),
    Effect.asVoid(publish(limit)),
    Effect.asVoid(setActive({ ...limit, active: false })),
    Effect.asVoid(setActive({ ...limit, active: true })),
  ]) {
    const error = yield* Effect.flip(operation.pipe(asDesigner))
    assert.strictEqual(error.code, 'CONFLICT')
    assert.strictEqual(error.status, 409)
    assert.include(error.message, '修订号已达上限')
  }
  assert.deepEqual(yield* getDefinition({ id }), last)
  assert.isEmpty((yield* listVersions({ id, limit: 10 })).items)
  assert.deepEqual(yield* audits, before)
  assert.deepEqual(yield* deleteDraft(limit).pipe(asDesigner), { id, deleted: true })

  // 即使历史数据的发布版本号领先修订号，也不能让发布操作溢出。
  const other = yield* saveDraft(draft).pipe(asDesigner)
  yield* db.use((d) =>
    d
      .update(approvalDefinitions)
      .set({ publishedVersion: max })
      .where(eq(approvalDefinitions.id, other.id)),
  )
  const exhausted = yield* Effect.flip(
    publish({ id: other.id, expectedRevision: other.revision }).pipe(asDesigner),
  )
  assert.strictEqual(exhausted.code, 'CONFLICT')
  assert.strictEqual((yield* getDefinition({ id: other.id })).revision, other.revision)
})

const services = Layer.mergeAll(
  AuditService.layerLive,
  AuthzService.layer,
  Layer.succeed(ApprovalBusinessAdapters, {
    [draft.businessType]: {
      fields: [],
      prepare: () => Effect.die('修订流程不应发起审批'),
      execute: () => Effect.die('修订流程不应执行业务'),
    },
  }),
)

describe('PGlite', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })
  it('跨定义不能重复起单，当前节点和事件均须属于本实例', async () => {
    const pg = harness.pg
    await pg.exec(`
      insert into "user"(name,username) values ('测试','fixture');
      insert into approval_definitions(key,name,business_type,graph) values ('a','a','order','{}'),('b','b','order','{}');
      insert into approval_versions(definition_id,version,graph) select id,1,graph from approval_definitions;
      insert into approval_instances(definition_id,version_id,version,definition_name,business_type,business_id,business_version,summary,fields,applicant_id)
        select definition_id,v.id,1,d.name,d.business_type,d.name,'1','test','{}',u.id from approval_versions v join approval_definitions d on d.id=v.definition_id cross join "user" u;
      insert into approval_nodes(instance_id,step_id,title,quorum,deadline_at) select id,'s','s',1,now() from approval_instances;
      update approval_instances i set current_node_id=n.id from approval_nodes n where n.instance_id=i.id;
    `)
    await expect(
      pg.exec("update approval_instances set business_id='a' where business_id='b'"),
    ).rejects.toMatchObject({ code: '23505' })
    await Promise.all(
      [
        'update approval_instances i set current_node_id=n.id from approval_nodes n where n.instance_id<>i.id',
        "insert into approval_events(instance_id,node_id,kind) select i.id,n.id,'approved' from approval_instances i join approval_nodes n on n.instance_id<>i.id",
        "insert into approval_active_definitions select 'other',id from approval_definitions limit 1",
      ].map((statement) => expect(pg.exec(statement)).rejects.toMatchObject({ code: '23503' })),
    )
    await harness.truncateAllTables()
  })
  it.effect('校验修订号冲突、满值删除和审计', () =>
    harness
      .runInRollbackTx(() => checkRevisions)
      .pipe(Effect.provide(services), Effect.provide(harness.dbLayer)),
  )
})

// 仅用随机账号和回滚事务，不需要执行器专用库。复用 CI 已初始化的并发测试库。
const url = process.env['VERLUMA_TEST_POSTGRES_URL']
describe.skipIf(!url)('独立 PostgreSQL', () => {
  it.live('校验修订号冲突、满值删除和审计', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      yield* db
        .withTransaction(
          checkRevisions.pipe(Effect.andThen(Effect.fail({ _tag: 'Rollback' as const }))),
        )
        .pipe(Effect.catchTag('Rollback', () => Effect.void))
    }).pipe(Effect.provide(services), Effect.provide(DbService.layerPostgres(url!))),
  )
})
