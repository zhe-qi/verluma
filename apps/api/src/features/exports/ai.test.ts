// oxlint-disable vitest/no-standalone-expect -- 断言在 Effect 生成器中执行。
import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { it } from '@effect/vitest'
import { eq, inArray, sql } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { describe, expect, vi, afterEach, beforeEach } from 'vitest'

import { listProposals, propose, reviewProposal } from '#features/proposals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { createOutboxDispatchTask } from '#infra/outbox'
import { SessionStoreService } from '#infra/session-store'
import { StorageService } from '#infra/storage.layer'
import { CsvService } from '#infra/table-capabilities'
import { createAiCapabilityRegistry } from '#shared/ai/capabilities'
import {
  matchesChange,
  matchesWriteTarget,
  normalizedGoal,
  parseTaskRequest,
} from '#shared/ai/task-target'
import { ProposalExports } from '#shared/controlled-export'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { moduleAvailable } from '#testing/module-availability'
import { createHatchetStub, storageLayerStub, redisLayerStub } from '#testing/stubs/index'
import {
  ListExportJobsInputSchema,
  type ProposalCard,
  type ProposalDecision,
  type ProposedChange,
} from '@verluma/contract'
import { ALL_PERMISSIONS } from '@verluma/contract/permissions'
import {
  auditLogs,
  proposals,
  users,
  roles,
  userRoles,
  dictTypes,
  dictItems,
  outboxEvents,
  exportJobs,
  resources,
} from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { createAiCapabilities } from './ai.ts'
import {
  proposalExports,
  executeExportJob,
  EXPORT_FILE_TASK_DESC,
  presignExportDownload,
  getExportJobById,
  listExportJobs,
} from './service.ts'

it('未知工具和无效导出类型均无法解析读权，合法类型保留业务读权', () => {
  const registry = createAiCapabilityRegistry([createAiCapabilities()])
  expect(registry.writeToolReadPermissions('unknown')).toBeNull()
  for (const args of [null, {}, { jobType: 'unknown' }]) {
    expect(registry.writeToolReadPermissions('createExportJob', args)).toBeNull()
  }
  expect(registry.writeToolReadPermissions('createExportJob', { jobType: 'users' })).toEqual([
    'export:read',
    'user:read',
  ])
})

it('字典 XLSX 指令只能匹配同格式写入，不得改成 CSV 提案或复用其指纹', () => {
  const intent = '导出启用的字典为 XLSX'
  const command = { jobType: 'dicts', format: 'xlsx', filters: { status: 'active' } }
  expect(matchesWriteTarget('createExportJob', command, intent)).toBe(true)
  expect(matchesWriteTarget('createExportJob', { ...command, format: 'csv' }, intent)).toBe(false)
  expect(matchesWriteTarget('createExportJob', command, '导出启用字典 CSV XLSX')).toBe(false)
  const request = parseTaskRequest(intent)
  expect(matchesChange({ kind: 'export', status: 'active', keyword: '' }, request, [], false)).toBe(
    false,
  )
  expect(normalizedGoal(request)).toMatchObject({ format: 'xlsx' })
  expect(normalizedGoal(request)).not.toEqual(normalizedGoal(parseTaskRequest('导出启用的字典')))
})

it('缺少 CSV 时 AI 不能生成对应的导出预览，模型参数只列出授权业务和可用格式', async () => {
  const tool = createAiCapabilities().writeTools![0]!
  const runtime = CsvService.of({ formats: ['xlsx'], templates: new Map() })
  const inputs = proposalExports.toolInputs(new Set(['export:create', 'export:read', 'dict:read']))
  const available = await Effect.runPromise(inputs.pipe(Effect.provideService(CsvService, runtime)))
  expect(available?.csv).toBe(false)
  expect(available?.schema.safeParse({ jobType: 'dicts', format: 'xlsx' }).success).toBe(true)
  expect(available?.schema.safeParse({ jobType: 'users', format: 'xlsx' }).success).toBe(false)
  expect(available?.schema.safeParse({ jobType: 'dicts' }).success).toBe(false)
  const preview = tool.buildProposal(
    { jobType: 'dicts', format: 'csv' },
    { redactFields: new Set(), lock: false },
  )
  // 此工具在预览时只读取可选表格服务，不需要数据库或其他业务图层。
  const result = await Effect.runPromise(
    Effect.result(preview).pipe(
      Effect.provideService(CsvService, runtime),
    ) as Effect.Effect<unknown>,
  )
  expect(result).toMatchObject({ _tag: 'Failure', failure: { code: 'UNPROCESSABLE_ENTITY' } })
  runtime.formats = []
  expect(
    await Effect.runPromise(inputs.pipe(Effect.provideService(CsvService, runtime))),
  ).toBeUndefined()
})

// 需要专用临时库。用真实提交模拟跨请求断连，保留证据供复核。
const url = process.env['VERLUMA_PROPOSAL_TEST_DATABASE_URL']
const dbLayer = DbService.layerPostgres(url ?? '')
const layer = Layer.mergeAll(
  dbLayer,
  AuthzService.layer,
  AuditService.layerLive.pipe(Layer.provide(dbLayer)),
  SessionStoreService.layer.pipe(Layer.provide(dbLayer)),
  Layer.succeed(ModuleRegistry, moduleRegistry),
  Layer.succeed(ProposalExports, proposalExports),
  createHatchetStub(false).layer,
  storageLayerStub(),
  CsvService.layer,
  redisLayerStub(),
  SseHubService.layer(),
)
const fixture = Effect.fnUntraced(function* () {
  const db = yield* DbService
  const owner = randomUUID(),
    other = randomUUID(),
    ids = [randomUUID(), randomUUID()].sort()
  const code = 'p4_' + randomUUID().slice(0, 8)
  yield* db.use((d) =>
    d.insert(users).values(
      [owner, other, ...ids].map((id, i) => ({
        id,
        username: 'test_' + id,
        name: '虚构账号',
        isSuperAdmin: i < 2,
      })),
    ),
  )
  const [parent] = yield* db.use((d) =>
    d.insert(dictTypes).values({ name: '受控测试', code }).returning(),
  )
  const store = yield* SessionStoreService
  const now = yield* currentInstant
  for (const id of [owner, other]) {
    yield* store.seedSession({
      id,
      userId: id,
      token: randomUUID(),
      expiresAt: now.add({ hours: 1 }),
    })
  }
  const as = <A, E, R>(id: string, program: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const user = yield* loadPrincipalFromDb(id, true)
      if (!user) {
        return yield* appError('UNAUTHORIZED')
      }
      return yield* program.pipe(
        Effect.provideService(CurrentActor, user),
        Effect.provideService(CurrentRequestContext, {
          user,
          authMode: 'cookie',
          sessionId: id,
          traceId: randomUUID(),
          userAgent: null,
          ipAddress: null,
        }),
      )
    })
  const item = { kind: 'item', code, label: '待处理', value: 'pending' } as const
  const create = (change: ProposedChange, key: string = randomUUID()) =>
    as(owner, propose(change, { source: 'embedded', key, callId: randomUUID() }))
  const read = (id: string, who: string = owner) => as(who, reviewProposal(id))
  const decide = (
    card: ProposalCard,
    decision: ProposalDecision['decision'],
    who: string = owner,
  ) =>
    as(
      who,
      reviewProposal(card.id, {
        id: card.id,
        digest: card.digest,
        version: card.version,
        decision,
      }),
    )
  const count = () =>
    db.use((d) => d.select().from(dictItems).where(eq(dictItems.dictTypeId, parent!.id)))
  const statuses = () =>
    db
      .use((d) => d.select({ status: users.status }).from(users).where(inArray(users.id, ids)))
      .pipe(Effect.map((rows) => rows.map((r) => r.status)))
  return {
    db,
    as,
    owner,
    other,
    ids,
    item,
    create,
    read,
    decide,
    count,
    statuses,
    code,
    parent: parent!,
  }
})
describe.skipIf(!url)('P4 独立 PostgreSQL 事务', () => {
  beforeEach(() => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
  })
  afterEach(() => vi.unstubAllEnvs())
  it.live('同键异参、旧版本、撤权和回滚后不留脏写，并发确认仅一次', () =>
    Effect.gen(function* () {
      const { owner, other, create, read, decide, item, count, db } = yield* fixture()
      const key = randomUUID()
      const { id } = yield* create(item, key)
      expect((yield* create(item, key)).id).toBe(id)
      expect((yield* Effect.flip(create({ ...item, label: '变更' }, key))).code).toBe('CONFLICT')
      expect((yield* Effect.flip(read(id, other))).code).toBe('NOT_FOUND')
      const card = yield* read(id)
      const confirm = { action: 'confirm' } as const
      expect((yield* Effect.flip(decide({ ...card, version: 2 }, confirm))).code).toBe('CONFLICT')
      expect((yield* Effect.flip(decide({ ...card, digest: '0'.repeat(64) }, confirm))).code).toBe(
        'CONFLICT',
      )
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)))
      expect((yield* Effect.flip(decide(card, confirm))).code).toBe('FORBIDDEN')
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: true }).where(eq(users.id, owner)))
      const audit = yield* AuditService
      const fail = AuditService.of({
        record: (resource, details) =>
          audit
            .record(resource, details)
            .pipe(Effect.andThen(Effect.fail(appError('INTERNAL_SERVER_ERROR')))),
      })
      expect(
        (yield* Effect.flip(decide(card, confirm).pipe(Effect.provideService(AuditService, fail))))
          .code,
      ).toBe('INTERNAL_SERVER_ERROR')
      expect(yield* count()).toHaveLength(0)
      expect((yield* read(id)).state).toBe('pending')
      const results = yield* Effect.all([decide(card, confirm), decide(card, confirm)], {
        concurrency: 2,
      })
      expect(results[0]).toEqual(results[1])
      const items = yield* count()
      expect(items).toHaveLength(1)
      expect(results[0]).toMatchObject({
        decidedBy: owner,
        state: 'confirmed',
        result: { id: items[0]!.id, value: 'pending' },
      })
      const logs = yield* db.use((d) =>
        d.select().from(auditLogs).where(eq(auditLogs.actorId, owner)),
      )
      expect(logs).toHaveLength(1)
      expect(logs[0]!.resourceId).toBe(items[0]!.id)
      const [stored] = yield* db.use((d) => d.select().from(proposals).where(eq(proposals.id, id)))
      expect(stored!.auditIds).toEqual([logs[0]!.id])
    }).pipe(Effect.provide(layer)),
  )
  it.effect('目标变化、过期、旧能力版本、取消抢先均不执行', () =>
    Effect.gen(function* () {
      const { db, owner, create, read, decide, item, count, parent } = yield* fixture()
      const start = () => create(item).pipe(Effect.flatMap((r) => read(r.id)))
      const frozen = yield* start()
      vi.stubEnv('AGENT_WRITES', 'drain')
      expect((yield* Effect.flip(decide(frozen, { action: 'confirm' }))).code).toBe(
        'UNPROCESSABLE_ENTITY',
      )
      expect((yield* decide(frozen, { action: 'cancel' })).state).toBe('cancelled')
      vi.stubEnv('AGENT_WRITES', 'enabled')
      const a = yield* start()
      const b = yield* start()
      const c = yield* start()
      const d = yield* start()
      const confirm = { action: 'confirm' } as const
      yield* db.use((q) => q.update(proposals).set({ revision: 0 }).where(eq(proposals.id, a.id)))
      expect((yield* Effect.flip(decide(a, confirm))).code).toBe('CONFLICT')
      yield* db.use((q) =>
        q.update(dictTypes).set({ name: '已改名' }).where(eq(dictTypes.id, parent.id)),
      )
      expect((yield* decide(b, confirm)).state).toBe('invalid')
      expect((yield* decide(c, { action: 'cancel' })).state).toBe('cancelled')
      expect((yield* decide(c, confirm)).state).toBe('cancelled')
      const future = Temporal.Instant.from(d.expiresAt).epochMilliseconds + 1
      // 让会话在提案过期时仍有效，确保命中的是提案冲突而非闲置注销。
      yield* TestClock.adjust('14 minutes')
      expect(yield* (yield* SessionStoreService).recordActivity(owner, owner, false)).not.toBeNull()
      yield* TestClock.setTime(future)
      expect((yield* Effect.flip(decide(d, confirm))).code).toBe('CONFLICT')
      expect(yield* count()).toHaveLength(0)
    }).pipe(Effect.provide(layer)),
  )
  it.live.skipIf(!moduleAvailable('approvals'))('跨人审批拒绝、自批、双方撤权和重复批准', () =>
    Effect.gen(function* () {
      const { as, db, create, read, decide, ids, owner, other, statuses } = yield* fixture()
      const change = { kind: 'disable', ids } as const
      const without = create(change).pipe(
        Effect.provideService(ModuleRegistry, {
          ...moduleRegistry,
          approvalRequirement: undefined,
        }),
      )
      expect((yield* Effect.flip(without)).code).toBe('UNPROCESSABLE_ENTITY')
      const start = () => create(change).pipe(Effect.flatMap((r) => read(r.id)))
      const submit = { action: 'submit', reviewerId: other } as const
      const approve = { action: 'approve' } as const
      const first = yield* start()
      expect((yield* Effect.flip(decide(first, { ...submit, reviewerId: owner }))).code).toBe(
        'NOT_FOUND',
      )
      expect((yield* Effect.flip(decide(first, { action: 'confirm' }))).code).toBe('NOT_FOUND')
      expect(
        (yield* Effect.flip(decide(first, { ...submit, reviewerId: randomUUID() }))).code,
      ).toBe('NOT_FOUND')
      const review = yield* decide(first, submit)
      expect((yield* Effect.flip(decide(review, approve))).code).toBe('NOT_FOUND')
      expect(yield* statuses()).toEqual(['active', 'active'])
      expect((yield* decide(review, { action: 'reject' }, other)).state).toBe('rejected')
      expect((yield* decide(review, approve, other)).state).toBe('rejected')
      expect(yield* statuses()).toEqual(['active', 'active'])
      const pending = yield* decide(yield* start(), submit)
      expect(yield* as(other, listProposals())).toContainEqual(
        expect.objectContaining({ id: pending.id, assigned: true }),
      )
      for (const id of [owner, other]) {
        yield* db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, id)))
        expect((yield* Effect.flip(decide(pending, approve, other))).code).toBe('FORBIDDEN')
        yield* db.use((d) => d.update(users).set({ isSuperAdmin: true }).where(eq(users.id, id)))
        expect(yield* statuses()).toEqual(['active', 'active'])
      }
      const result = yield* Effect.all(
        [decide(pending, approve, other), decide(pending, approve, other)],
        { concurrency: 2 },
      )
      expect(result[0]).toEqual(result[1])
      expect(result[0]).toMatchObject({
        state: 'approved',
        actorId: owner,
        decidedBy: other,
        result: { ids },
      })
      expect(yield* statuses()).toEqual(['disabled', 'disabled'])
      const logs = yield* db.use((d) =>
        d.select().from(auditLogs).where(eq(auditLogs.actorId, other)),
      )
      expect(logs.map((log) => log.action)).toEqual(['user:batch-status'])
    }).pipe(Effect.provide(layer)),
  )
  it.live.skipIf(!moduleAvailable('approvals'))(
    '审批人范围收窄后不可批准，发起人仍能查看与撤销',
    () =>
      Effect.gen(function* () {
        const { db, create, read, decide, ids, other, statuses } = yield* fixture()
        const roleId = randomUUID()
        const permissions = ALL_PERMISSIONS.filter((p) =>
          ['user:read', 'user:write', 'approval:read', 'approval:vote'].includes(p),
        )
        yield* db.use((d) =>
          d
            .insert(roles)
            .values({ id: roleId, code: roleId, name: '测试审批', dataScope: 'ALL', permissions }),
        )
        yield* db.use((d) => d.insert(userRoles).values({ roleId, userId: other }))
        yield* db.use((d) =>
          d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, other)),
        )
        const card = yield* read((yield* create({ kind: 'disable', ids })).id)
        const review = yield* decide(card, { action: 'submit', reviewerId: other })
        yield* db.use((d) =>
          d.update(roles).set({ dataScope: 'SELF_ONLY' }).where(eq(roles.id, roleId)),
        )
        expect((yield* Effect.flip(decide(review, { action: 'approve' }, other))).code).toBe(
          'DATA_SCOPE_DENIED',
        )
        expect((yield* decide(yield* read(card.id), { action: 'cancel' })).state).toBe('cancelled')
        expect(yield* statuses()).toEqual(['active', 'active'])
      }).pipe(Effect.provide(layer)),
  )
  it.live.skipIf(!moduleAvailable('approvals'))(
    '取消与批准抢同一版本，实际写入和最终状态一致',
    () =>
      Effect.gen(function* () {
        const { db, create, read, decide, ids, other, statuses } = yield* fixture()
        const card = yield* read((yield* create({ kind: 'disable', ids })).id)
        const submitted = yield* decide(card, { action: 'submit', reviewerId: other })
        const [a, b] = yield* Effect.all(
          [
            decide(submitted, { action: 'cancel' }),
            decide(submitted, { action: 'approve' }, other),
          ],
          { concurrency: 2 },
        )
        expect(a).toEqual(b)
        const approved = a.state === 'approved'
        expect(['cancelled', 'approved']).toContain(a.state)
        expect(yield* statuses()).toEqual(Array(2).fill(approved ? 'disabled' : 'active'))
        expect(
          yield* db.use((d) => d.select().from(auditLogs).where(eq(auditLogs.actorId, other))),
        ).toHaveLength(approved ? 1 : 0)
      }).pipe(Effect.provide(layer)),
  )
  it.live('确认导出提案时缺少预算，拒绝受理并保留可重试的原提案', () =>
    Effect.gen(function* () {
      const { db, create, read, decide, code, owner } = yield* fixture()
      const card = yield* read(
        (yield* create({ kind: 'export', keyword: code, status: 'active' })).id,
      )
      const confirm = { action: 'confirm' } as const
      vi.stubEnv('NODE_ENV', 'development')
      vi.stubEnv('VERLUMA_TRANSFER_BUDGET', '')
      const error = yield* Effect.flip(decide(card, confirm))
      expect(error).toMatchObject({ _tag: 'CapacityUnavailable', code: 'SERVICE_UNAVAILABLE' })
      expect(yield* db.use((d) => d.$count(exportJobs, eq(exportJobs.ownerId, owner)))).toBe(0)
      expect(yield* db.use((d) => d.$count(auditLogs, eq(auditLogs.actorId, owner)))).toBe(0)
      expect(yield* read(card.id)).toEqual(card)
      vi.stubEnv('NODE_ENV', 'test')
      const accepted = yield* decide(card, confirm)
      expect(accepted.jobStatus).toBe('pending')
    }).pipe(Effect.provide(layer)),
  )
  it.live('导出受理后数据发生变化时，不生成未经确认的文件', () =>
    Effect.gen(function* () {
      const { db, create, read, decide, parent, code } = yield* fixture()
      const card = yield* read(
        (yield* create({ kind: 'export', keyword: code, status: 'active' })).id,
      )
      const { result } = yield* decide(card, { action: 'confirm' })
      if (result?.kind !== 'export') {
        throw new Error('导出未受理')
      }
      yield* db.use((d) =>
        d.update(dictTypes).set({ name: '内容已变化' }).where(eq(dictTypes.id, parent.id)),
      )
      expect(
        (yield* Effect.flip(
          executeExportJob({ exportJobId: result.id, protocolVersion: 1 }, 'test-run'),
        )).code,
      ).toBe('UNPROCESSABLE_ENTITY')
      expect((yield* read(card.id)).jobStatus).toBe('failed')
      const logs = yield* db.use((d) =>
        d.select().from(auditLogs).where(eq(auditLogs.resourceId, result.id)),
      )
      expect(logs.map((row) => row.action)).toEqual(['export:create'])
    }).pipe(Effect.provide(layer)),
  )
  it.live('字典导出按确认范围生成一份 CSV，重试期间仅报告待处理，非所有者不能查询或下载', () =>
    Effect.gen(function* () {
      const { db, create, read, decide, owner, as, other, ids, code, parent } = yield* fixture()
      const outsider = ids[0]!
      const roleId = randomUUID()
      const permissions = ALL_PERMISSIONS.filter((p) =>
        ['ai:use', 'ai:mutate', 'dict:read', 'export:read', 'export:create'].includes(p),
      )
      yield* db.use((d) =>
        d.insert(roles).values({ id: roleId, code: roleId, name: '字典导出', permissions }),
      )
      yield* db.use((d) =>
        d.insert(userRoles).values([owner, outsider].map((userId) => ({ roleId, userId }))),
      )
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)))
      yield* db.use((d) =>
        d.insert(dictTypes).values([
          { code: code + '_disabled', name: '已停用', status: 'disabled' },
          { code: 'other_' + randomUUID().slice(0, 8), name: '其他类型' },
        ]),
      )
      const filters = { keyword: code, status: 'active' } as const
      const card = yield* read((yield* create({ kind: 'export', ...filters })).id)
      expect(card.diff).toMatchObject({ kind: 'export', ...filters, rows: [{ id: parent.id }] })
      const jobs = () => db.use((d) => d.$count(exportJobs, eq(exportJobs.ownerId, owner)))
      expect(yield* jobs()).toBe(0)
      const [left, right] = yield* Effect.all(
        [decide(card, { action: 'confirm' }), decide(card, { action: 'confirm' })],
        { concurrency: 2 },
      )
      expect(left).toEqual(right)
      expect(left.jobStatus).toBe('pending')
      if (left.result?.kind !== 'export') {
        throw new Error('导出未受理')
      }
      const id = left.result.id
      const input = { exportJobId: id, protocolVersion: 1 } as const
      const storage = yield* StorageService
      const failure = yield* Effect.flip(
        executeExportJob(input, 'retry', true).pipe(
          Effect.provideService(StorageService, {
            ...storage,
            stage: () => appError('INTERNAL_SERVER_ERROR'),
          }),
        ),
      )
      expect(failure.code).toBe('INTERNAL_SERVER_ERROR')
      expect((yield* read(card.id)).jobStatus).toBe('pending')
      expect(yield* as(owner, getExportJobById(id))).toMatchObject({
        attempts: 1,
        status: 'pending',
        resourceId: null,
        filters,
      })
      expect((yield* Effect.flip(as(owner, presignExportDownload(id)))).code).toBe(
        'STATE_TRANSITION_CONFLICT',
      )
      expect(yield* decide(card, { action: 'confirm' })).toEqual(left)
      const run = yield* executeExportJob(input, 'retry')
      expect(run).toMatchObject({ outcome: 'succeeded', rowCount: 1 })
      expect((yield* read(card.id)).jobStatus).toBe('succeeded')
      expect(yield* jobs()).toBe(1)
      for (const viewer of [owner, other]) {
        expect(yield* as(viewer, getExportJobById(id))).toMatchObject({
          attempts: 2,
          status: 'succeeded',
          resourceId: run.resourceId,
          filters,
        })
        expect(yield* as(viewer, presignExportDownload(id))).toMatchObject({
          jobId: id,
          resourceId: run.resourceId,
        })
      }
      expect(
        (yield* as(outsider, listExportJobs(ListExportJobsInputSchema.parse({ jobType: 'dicts' }))))
          .pagination.total,
      ).toBe(0)
      expect((yield* Effect.flip(as(outsider, getExportJobById(id)))).code).toBe(
        'DATA_SCOPE_DENIED',
      )
      expect((yield* Effect.flip(as(outsider, presignExportDownload(id)))).code).toBe(
        'DATA_SCOPE_DENIED',
      )
      const [file] = yield* db.use((d) =>
        d.select().from(resources).where(eq(resources.id, run.resourceId!)),
      )
      const body = yield* storage.getObject(file!.objectKey)
      expect(new TextDecoder().decode(body!).trimEnd().split('\r\n')).toEqual([
        '编码,名称,状态,排序号,创建时间',
        [code, parent.name, 'active', parent.sortOrder, parent.createdAt.toString()].join(','),
      ])
    }).pipe(Effect.provide(layer)),
  )
  const engine = createHatchetStub()
  it.live('提交后中断、补投应答丢失、重复消费和下载撤权', () =>
    Effect.gen(function* () {
      const { db, create, read, decide, owner, as, code } = yield* fixture()
      const card = yield* read(
        (yield* create({ kind: 'export', keyword: code, status: 'active' })).id,
      )
      const confirm = { action: 'confirm' } as const
      const accepted = yield* decide(card, confirm)
      if (accepted.result?.kind !== 'export') {
        throw new Error('导出未受理')
      }
      const id = accepted.result.id
      expect(accepted.jobStatus).toBe('pending')
      expect((yield* Effect.flip(as(owner, presignExportDownload(id)))).code).toBe(
        'STATE_TRANSITION_CONFLICT',
      )
      expect(yield* decide(card, confirm)).toEqual(accepted)
      expect(
        yield* db.use((d) => d.select().from(exportJobs).where(eq(exportJobs.ownerId, owner))),
      ).toHaveLength(1)
      const [intent] = yield* db.use((d) =>
        d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, id)),
      )
      expect(intent).toMatchObject({ attempts: 0, deliveredAt: null })

      const tick = createOutboxDispatchTask([EXPORT_FILE_TASK_DESC])
      const dispatch = tick.execute(
        {},
        {
          taskName: tick.name,
          traceId: randomUUID(),
          runId: randomUUID(),
          attempt: 1,
          signal: new AbortController().signal,
        },
      )
      yield* Effect.gen(function* () {
        const real = yield* HatchetService
        const lost = HatchetService.of({
          ...real,
          runNoWait: (...args) =>
            real
              .runNoWait(...args)
              .pipe(Effect.andThen(Effect.fail(appError('INTERNAL_SERVER_ERROR')))),
        })
        yield* dispatch.pipe(Effect.provideService(HatchetService, lost))
        yield* db.use((d) =>
          d
            .update(outboxEvents)
            .set({ nextAttemptAt: sql`now()` })
            .where(eq(outboxEvents.id, intent!.id)),
        )
        yield* dispatch
      }).pipe(Effect.provide(engine.layer))
      const sent = engine.controller.enqueued.filter((q) => q.input['exportJobId'] === id)
      expect(sent).toHaveLength(2)
      expect(sent[0]!.input).toEqual(sent[1]!.input)
      const runs = yield* Effect.all(
        [
          executeExportJob({ exportJobId: id, protocolVersion: 1 }, 'test-run'),
          executeExportJob({ exportJobId: id, protocolVersion: 1 }, 'test-run'),
        ],
        {
          concurrency: 2,
        },
      )
      expect(runs.map((r) => r.outcome).sort()).toEqual(['skipped', 'succeeded'])
      expect((yield* read(card.id)).jobStatus).toBe('succeeded')
      const logs = yield* db.use((d) =>
        d.select().from(auditLogs).where(eq(auditLogs.resourceId, id)),
      )
      expect(logs.map((row) => row.action).sort()).toEqual(['export:complete', 'export:create'])
      expect((yield* as(owner, presignExportDownload(id))).jobId).toBe(id)
      yield* db.use((d) => d.update(users).set({ isSuperAdmin: false }).where(eq(users.id, owner)))
      expect((yield* Effect.flip(as(owner, presignExportDownload(id)))).code).toBe('FORBIDDEN')
    }).pipe(Effect.provide(layer)),
  )
})
