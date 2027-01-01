// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的 Effect 生成器中。
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { describe, it } from '@effect/vitest'
import { eq, inArray, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { Spy, TestClock } from 'effect/testing'
import { afterAll, beforeAll, expect, vi } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { queryOrgMetricsForAi } from '#features/dashboard/ai.service'
import { executeExportJob, proposalExports } from '#features/exports/service'
import { resolveSemanticRoleForAi } from '#features/roles/ai'
import { listRoleMembers } from '#features/roles/service'
import { getUserById, listUsers } from '#features/users/service'
import { AiService, createAiService } from '#infra/ai/ai.layer'
import { AiEnvService, parseAiEnv, type AiEnv } from '#infra/ai/env'
import { AuditService, CurrentAuditLogCollector } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { EnvService, parseEnv, type AppEnv } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { SessionStoreService } from '#infra/session-store'
import { CsvService } from '#infra/table-capabilities'
import { WebhookService } from '#infra/webhook.layer'
import {
  AiCapabilityRegistry,
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
  type AiWriteToolCapability,
} from '#shared/ai/capabilities'
import { resolveSemanticDepartmentForAi } from '#shared/ai/department'
import { redactAiFields } from '#shared/ai/snapshot-projection'
import { updatePreview } from '#shared/ai/write-proposal'
import { ProposalExports } from '#shared/controlled-export'
import { currentInstant } from '#shared/current-instant'
import { setUserDepartment, setUserDepartments } from '#shared/data-scope/strategy'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createQuotaStubRedisLayer } from '#testing/ai-quota-scripts'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { hatchetLayerStub, redisLayerStub, storageLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import {
  AiChatRequestSchema,
  AiModelsSchema,
  ListAiAuditConversationsInputSchema,
  ListAiAuditMessagesOutputSchema,
  ListAiAuditToolExecutionsInputSchema,
  ListAiConversationsInputSchema,
  ListAiMessagesInputSchema,
  ListAiMessagesOutputSchema,
  type AiExecutionSnapshot,
  type Permission,
} from '@verluma/contract'
import {
  aiConversations,
  aiMessages,
  aiToolExecutionAuditLogs,
  aiToolExecutions,
  auditLogs,
  departments,
  roles,
  userRoles,
  dictItems,
  dictTypes,
  params,
  notices,
  exportJobs,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { AI_SNAPSHOT_PROJECTION_VERSION, HIDDEN_HISTORY, buildModelContextWindow } from './logic.ts'
import { listAuditExecutionsRepo } from './repo.ts'
import {
  digestAiModelProjection,
  decideAiTool,
  aiDecisionReceipt,
  prepareAiChat,
  prepareAiContinuation,
  executeAiReadTool,
  finishAiChat,
  proposeAiWriteTool,
  recordAiPageReadCredential,
  recordAiFailedToolExecution,
  getConversation,
  listAuditConversations,
  listAuditMessages,
  listAuditToolExecutions,
  listConversations,
  listMessages,
  listModels,
  removeConversation,
  renameConversation,
} from './service.ts'

const { userMember, userSuperAdmin, deptRd, deptOps, roleMember } = SEED_IDS
const member: AuthenticatedUser = {
  id: userMember,
  name: '研发成员',
  email: null,
  departmentId: deptRd,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [
    {
      id: roleMember,
      code: 'member',
      permissions: ['ai:use', 'user:read'],
      dataScope: 'ALL',
      customDepartmentIds: [],
      scopeOverrides: [],
    },
  ],
}

function withScope(
  actor: AuthenticatedUser,
  dataScope: AuthenticatedUser['roles'][number]['dataScope'],
  customDepartmentIds: string[] = [],
): AuthenticatedUser {
  return {
    ...actor,
    roles: actor.roles.map((role) => ({ ...role, dataScope, customDepartmentIds })),
  }
}

const asActor = <A, E, R>(program: Effect.Effect<A, E, R>, actor: AuthenticatedUser) =>
  Effect.provideService(program, CurrentActor, actor)

const text = (value: string) => [{ type: 'text', text: value }]
const conversation = Effect.fnUntraced(function* (
  overrides: Partial<typeof aiConversations.$inferInsert> = {},
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .insert(aiConversations)
      .values({
        userId: userMember,
        departmentId: deptRd,
        title: '测试会话',
        modelId: 'default',
        egressPolicyId: 'local-v1',
        ...overrides,
      })
      .returning(),
  )
  return row!
})

const message = Effect.fnUntraced(function* (
  input: Pick<typeof aiMessages.$inferInsert, 'conversationId' | 'sequence'> &
    Partial<typeof aiMessages.$inferInsert>,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .insert(aiMessages)
      .values({
        role: 'assistant',
        departmentId: deptRd,
        parts: text('已生成的回答'),
        traceId: 'ai-same-trace',
        sourceExecutionIds: [],
        ...input,
      })
      .returning(),
  )
  return row!
})

const execution = Effect.fnUntraced(function* (
  input: Pick<typeof aiToolExecutions.$inferInsert, 'conversationId' | 'toolCallId'> &
    Partial<typeof aiToolExecutions.$inferInsert>,
) {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .insert(aiToolExecutions)
      .values({
        actorId: userMember,
        departmentId: deptRd,
        toolName: 'queryUsers',
        riskTier: 'read',
        requiredPermission: 'user:read',
        argsJson: {},
        approvalStatus: 'not_required',
        executionStatus: 'succeeded',
        traceId: 'ai-same-trace',
        ...input,
      })
      .returning(),
  )
  return row!
})

function toolPart(executionId: string) {
  return {
    type: 'tool-queryUsers',
    executionId,
    requiredReadPermission: 'user:read',
    projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
    projectionDigest: '0'.repeat(64),
  }
}

function snapshot(overrides: Partial<AiExecutionSnapshot> = {}): AiExecutionSnapshot {
  return {
    projectionVersion: 'v3',
    egressPolicyId: 'local-v1',
    requiredReadPermissions: ['user:read'],
    redactFieldsHash: digestAiModelProjection([]),
    cardArgs: {},
    modelArgs: {},
    cardResult: { name: '冻结的姓名', status: 'active' },
    modelOutput: { name: '冻结的姓名' },
    ...overrides,
  }
}

const authzLayer = AuthzService.layer.pipe(Layer.provide(redisLayerStub()))
const requestActor = <A, E, R>(program: Effect.Effect<A, E, R>, actor: AuthenticatedUser) =>
  Effect.gen(function* () {
    const sessionStore = yield* SessionStoreService
    const sessionId = randomUUID()
    const now = yield* currentInstant
    yield* sessionStore.seedSession({
      id: sessionId,
      userId: actor.id,
      token: `tok-${sessionId}`,
      expiresAt: now.add({ hours: 24 }),
    })
    return yield* asActor(program, actor).pipe(
      Effect.provideService(CurrentRequestContext, {
        user: actor,
        traceId: 'ai-integration',
        authMode: 'cookie',
        sessionId,
        ipAddress: null,
        userAgent: null,
      }),
    )
  })

const submit = (env: AiEnv, conversationId?: string, text = '核对数据') =>
  prepareAiChat(
    {
      trigger: 'submit-message',
      message: { id: randomUUID(), text },
      conversationId,
      routeContext: { pathname: '/system/users' },
      browserPageRead: true,
    },
    env,
    new AbortController().signal,
  )

const approve = (card: { executionId: string }, conversationId: string) =>
  decideAiTool({ trigger: 'approve-tool', conversationId, executionId: card.executionId })

const syncClockToDatabase = Effect.gen(function* () {
  const db = yield* DbService
  const [row] = yield* db.use((d) =>
    d
      .select({ now: sql<number>`extract(epoch from clock_timestamp()) * 1000`.mapWith(Number) })
      .from(users)
      .limit(1),
  )
  yield* TestClock.setTime(Math.floor(row!.now))
})

const pgUrl = process.env['VERLUMA_TEST_POSTGRES_URL']
it.effect.skipIf(!pgUrl)('PostgreSQL 全量审计的子查询总数与筛选和越界总数均为 JSON 数字', () =>
  Effect.gen(function* () {
    const db = yield* DbService
    const result = yield* Effect.flip(
      db.withTransaction(
        Effect.gen(function* () {
          const id = randomUUID()
          yield* db.use((d) => d.insert(users).values({ id, username: id, name: '审计测试' }))
          const parent = yield* conversation({ userId: id, departmentId: null })
          yield* execution({
            conversationId: parent.id,
            actorId: id,
            departmentId: null,
            toolCallId: randomUUID(),
          })
          const input = ListAiAuditToolExecutionsInputSchema.parse({ pageSize: 1 })
          const all = { kind: 'ALL' } as const
          const first = yield* listAuditExecutionsRepo(input, all)
          expect(first.rows).toHaveLength(1)
          expect(first.total).toBeTypeOf('number')
          const beyond = yield* listAuditExecutionsRepo({ ...input, page: first.total + 1 }, all)
          expect(beyond).toEqual({ rows: [], total: first.total })
          const filtered = yield* listAuditExecutionsRepo(
            { ...input, conversationId: parent.id },
            all,
          )
          expect(filtered.total).toBe(1)
          return yield* Effect.fail('rollback' as const)
        }),
      ),
    )
    expect(result).toBe('rollback')
  }).pipe(Effect.provide(DbService.layerPostgres(pgUrl!))),
)

describe('AI 会话基础切片', () => {
  let harness: PgliteTestHarness
  let coreEnv: AppEnv
  let env: AiEnv
  const services = (
    capabilities: readonly AiCapabilityContribution[] = createFeatureAiCapabilities(),
    dbLayer: ReturnType<typeof DbService.layerPostgres> = harness.dbLayer,
  ) => {
    const hatchetLayer = hatchetLayerStub()
    const quotaRedisLayer = createQuotaStubRedisLayer()
    return Layer.mergeAll(
      dbLayer,
      authzLayer,
      quotaRedisLayer,
      SessionStoreService.layer.pipe(Layer.provide(dbLayer)),
      AuditService.layerLive.pipe(Layer.provide(dbLayer)),
      IdempotencyService.layer.pipe(Layer.provide(dbLayer)),
      hatchetLayer,
      storageLayerStub(),
      WebhookService.layer().pipe(Layer.provide(Layer.mergeAll(dbLayer, hatchetLayer))),
      AiService.layer(env),
      AiCapabilityRegistry.layer(capabilities),
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(ProposalExports, proposalExports),
      Layer.succeed(CsvService, CsvService.of({ formats: ['csv', 'xlsx'], templates: new Map() })),
      Layer.succeed(EnvService, coreEnv),
      Layer.succeed(AiEnvService, env),
    )
  }

  beforeAll(async () => {
    const defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    coreEnv = parseEnv(defaults)
    env = parseAiEnv({
      ...defaults,
      AI_MODELS_JSON: JSON.stringify([
        {
          id: 'default',
          model: 'default',
          label: '测试',
          provider: 'stub',
          providerName: '测试',
          supportsTools: true,
          contextWindowTokens: 32000,
          maxOutputTokens: 512,
          egressPolicyId: 'local-v1',
        },
      ]),
    })
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(() => harness.close())

  it.effect('只注册自定义能力也能读取页面、执行工具和审批写入', () => {
    const resourceId = randomUUID()
    const pathname = '/custom/widgets'
    const customEnv = { ...env, aiRedactFields: ['internal'] }
    const proposalSpec = { fieldLabels: { label: '名称' } }
    const filterVisibleAuditTargetIds = vi.fn<
      NonNullable<AiWriteToolCapability['filterVisibleAuditTargetIds']>
    >(() => Effect.succeed(new Set([resourceId])))
    const execute = Spy.effect(
      Effect.fnUntraced(function* ({ label }: { label: string }) {
        const db = yield* DbService
        const collector = yield* CurrentAuditLogCollector
        const [audit] = yield* db.use((d) =>
          d
            .insert(auditLogs)
            .values({
              actorId: userSuperAdmin,
              actorName: '测试管理员',
              action: 'widget:update',
              resourceType: 'widget',
              resourceId,
              traceId: 'custom-widget',
              afterSnapshot: { label },
            })
            .returning({ id: auditLogs.id }),
        )
        collector?.push(audit!.id)
        return { id: resourceId }
      }),
    )
    const capabilities: AiCapabilityContribution = {
      pages: [{ pathname, title: '部件', permission: 'ai:use' }],
      readTools: [
        defineReadTool({
          name: 'queryCustomWidget',
          description: '查询部件',
          shape: { internal: z.string() },
          required: 'ai:use',
          modelFields: ['label', 'internal'],
          projectCardArgs: (args) => args,
          execute: () =>
            Effect.succeed({ label: '原名称', internal: '敏感字段', cardOnly: '卡片备注' }),
        }),
      ],
      writeTools: [
        defineWriteTool({
          name: 'updateCustomWidget',
          description: '更新部件',
          permission: 'ai:mutate',
          readPermission: 'ai:use',
          schema: z.strictObject({ label: z.string() }),
          proposalSpec,
          buildProposal: (_input, args, { redactFields }) =>
            Effect.succeed(
              updatePreview(
                '更新部件',
                {
                  resourceType: 'widget',
                  resourceId,
                  names: { label: '原名称' },
                  expectedUpdatedAt: '2026-12-06T00:00:00Z',
                  expectedValues: { label: '原名称' },
                },
                args,
                redactFields,
                proposalSpec,
              ),
            ),
          execute,
          filterVisibleAuditTargetIds,
        }),
      ],
    }
    return Effect.gen(function* () {
      yield* syncClockToDatabase
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const db = yield* DbService
      yield* Effect.addFinalizer(() =>
        db
          .use((d) => d.delete(auditLogs).where(eq(auditLogs.resourceId, resourceId)))
          .pipe(Effect.orDie),
      )
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* prepareAiChat(
            {
              trigger: 'submit-message',
              pageProtocol: 2,
              message: { id: randomUUID(), text: '/tool updateCustomWidget {"label":"新名称"}' },
              routeContext: { pathname },
              browserPageRead: true,
            },
            customEnv,
            new AbortController().signal,
          )
          yield* Effect.addFinalizer(() =>
            db
              .use((d) =>
                d.delete(aiConversations).where(eq(aiConversations.id, turn.conversation.id)),
              )
              .pipe(Effect.orDie),
          )
          expect(turn.sourcePathname).toBe(pathname)
          expect(turn.runtimeContextBlock).toContain('"title":"部件"')
          expect(turn.definitions.map(({ name }) => name)).toEqual([
            'openPage',
            'queryCustomWidget',
            'readPageContext',
            'updateCustomWidget',
          ])
          for (const name of ['openPage', 'readPageContext']) {
            expect(
              turn.definitions.find((definition) => definition.name === name)?.schema,
            ).toMatchObject({ properties: { pathname: { enum: [pathname] } } })
          }
          const pageSource = yield* recordAiPageReadCredential(
            turn,
            { pathname, field: 'filters' },
            'page',
          )
          const read = yield* executeAiReadTool(
            turn,
            'queryCustomWidget',
            { internal: '敏感参数' },
            'read',
          )
          expect(read.card.args).toEqual({})
          expect(read.card.result).toEqual({ label: '原名称', cardOnly: '卡片备注' })
          expect(read.modelOutput).toEqual({ label: '原名称' })
          expect(read.modelArgs).toEqual({})
          expect(read.redactHits).toBe(4)
          const sourceExecutionIds = [pageSource, read.card.executionId]
          const card = yield* proposeAiWriteTool(
            turn,
            'updateCustomWidget',
            { label: '新名称' },
            'write',
            sourceExecutionIds,
          )
          expect(card).toMatchObject({
            changeSummary: '更新部件',
            proposal: {
              target: { resourceType: 'widget' },
              changes: [{ label: '名称', after: '新名称' }],
            },
          })
          yield* finishAiChat(
            turn,
            {
              parts: [read.part],
              searchText: '',
              sourceExecutionIds,
              finishReason: 'tool_calls',
              inputTokens: 1,
              outputTokens: 1,
            },
            0,
          )
          expect(Spy.runs(execute)).toHaveLength(0)
          const decision = yield* approve(card, turn.conversation.id)
          expect(
            Spy.runs(execute).map(({ args: [input], exit }) => [input.label, exit?._tag]),
          ).toEqual([['新名称', 'Success']])
          expect((yield* approve(card, turn.conversation.id)).changed).toBe(false)
          expect(Spy.runs(execute)).toHaveLength(1)
          expect((yield* aiDecisionReceipt(decision)).resultSummary).toEqual({ resourceId })
          const audit = yield* listAuditToolExecutions(
            ListAiAuditToolExecutionsInputSchema.parse({ conversationId: turn.conversation.id }),
          )
          expect(
            audit.items.find((item) => 'id' in item && item.id === card.executionId),
          ).toMatchObject({ proposal: card.proposal, auditLogIds: [expect.any(String)] })
          expect(filterVisibleAuditTargetIds).toHaveBeenCalledExactlyOnceWith([resourceId], {
            kind: 'ALL',
          })
        }),
        actor,
      )
    }).pipe(
      Effect.scoped,
      Effect.provideService(AiEnvService, customEnv),
      Effect.provide(services([capabilities])),
    )
  })

  it.effect('倒序游标分页稳定，支持默认值、上限、空页和会话边界', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { id } = yield* conversation()
          const other = yield* conversation()
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(aiMessages).values(
              Array.from({ length: 52 }, (_, index) => ({
                conversationId: id,
                sequence: index + 1,
                role: 'user' as const,
                traceId: 'same',
                parts: text('同一事务时间下仍按序号分页'),
              })),
            ),
          )
          const first = yield* listMessages(ListAiMessagesInputSchema.parse({ id }))
          expect(
            ListAiMessagesOutputSchema.parse(first).items.map(({ sequence }) => sequence),
          ).toEqual(Array.from({ length: 30 }, (_, index) => 52 - index))
          expect(first.hasMore).toBe(true)
          const second = yield* listMessages({ id, limit: 50, cursor: first.nextCursor! })
          expect(second.items.map(({ sequence }) => sequence)).toEqual(
            Array.from({ length: 22 }, (_, index) => 22 - index),
          )
          expect(second).toMatchObject({ hasMore: false, nextCursor: null })
          const max = yield* listMessages({ id, limit: 50 })
          expect(max.items).toHaveLength(50)
          expect(max.items.at(-1)?.sequence).toBe(3)
          expect(ListAiMessagesInputSchema.safeParse({ id, limit: 51 }).success).toBe(false)
          expect(yield* listMessages({ id: other.id, limit: 30 })).toEqual({
            items: [],
            hasMore: false,
            nextCursor: null,
          })
          expect(
            (yield* Effect.flip(
              listMessages({ id: other.id, limit: 30, cursor: first.nextCursor! }),
            )).code,
          ).toBe('INVALID_CURSOR')
          expect((yield* Effect.flip(listMessages({ id, limit: 30, cursor: 'bad' }))).code).toBe(
            'INVALID_CURSOR',
          )
        }),
      )
      .pipe(Effect.provide(services()), Effect.provideService(CurrentActor, member)),
  )

  it.effect('会话列表、改名和软删仅作用于本人，其他用户各入口均返回 404', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const mine = yield* conversation({ title: '本人原始标题' })
          const other = yield* conversation({ userId: userSuperAdmin, title: '他人会话' })
          expect(
            (yield* listConversations(ListAiConversationsInputSchema.parse({ keyword: '会话' })))
              .items,
          ).toEqual([])
          for (const error of [
            yield* Effect.flip(getConversation(other.id)),
            yield* Effect.flip(listMessages({ id: other.id, limit: 30 })),
            yield* Effect.flip(renameConversation({ id: other.id, title: '不得更新' })),
            yield* Effect.flip(removeConversation(other.id)),
          ]) {
            expect(error).toMatchObject({ code: 'NOT_FOUND', status: 404 })
          }
          expect(yield* renameConversation({ id: mine.id, title: '本人会话' })).toMatchObject({
            title: '本人会话',
          })
          expect(
            (yield* listConversations(
              ListAiConversationsInputSchema.parse({ keyword: '会话' }),
            )).items.map(({ id }) => id),
          ).toEqual([mine.id])
          expect(yield* removeConversation(mine.id)).toEqual({ id: mine.id, deleted: true })
          expect((yield* Effect.flip(getConversation(mine.id))).status).toBe(404)
          const [stored] = yield* db.use((d) =>
            d.select().from(aiConversations).where(eq(aiConversations.id, mine.id)),
          )
          expect(stored?.deletedAt).toBeInstanceOf(Temporal.Instant)
        }),
      )
      .pipe(Effect.provide(services()), Effect.provideService(CurrentActor, member)),
  )

  it.effect('治理审计按会话与逐条快照校验部门范围，只返回当前可见执行单的精确审计 ID', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { id } = yield* conversation()
          const inaccessible = yield* conversation({ departmentId: deptOps })
          const old = yield* message({ conversationId: id, sequence: 1 })
          const afterTransfer = yield* message({
            conversationId: id,
            sequence: 3,
            departmentId: deptOps,
            parts: text('调岗后内容'),
          })
          const oldExec = yield* execution({
            conversationId: id,
            messageId: old.id,
            toolCallId: 'old',
            argsJson: { toolVersion: 3, input: {} },
            scopeSnapshot: { kind: 'ALL' },
            snapshotJson: snapshot(),
          })
          yield* db.use((d) =>
            d
              .update(aiMessages)
              .set({
                parts: [
                  ...text('已生成的回答'),
                  { type: 'reasoning', text: '敏感推理内容' },
                  toolPart(oldExec.id),
                ],
                searchText: '已生成的回答 敏感检索内容',
                sourceExecutionIds: [oldExec.id],
              })
              .where(eq(aiMessages.id, old.id)),
          )
          const afterExec = yield* execution({
            conversationId: id,
            messageId: afterTransfer.id,
            departmentId: deptOps,
            toolCallId: 'after',
            toolName: 'getUserDetail',
            argsJson: { toolVersion: 3, input: { id: userMember } },
            scopeSnapshot: { kind: 'DEPT', departmentId: deptOps },
            snapshotJson: snapshot(),
          })
          yield* message({
            conversationId: id,
            sequence: 2,
            sourceExecutionIds: [afterExec.id],
            parts: text('跨部门间接引用'),
          })
          yield* setUserDepartment(userMember, deptOps)

          const audit = yield* AuditService
          const trace = {
            traceId: 'ai-same-trace',
            ipAddress: null,
            userAgent: null,
            authMode: 'cookie',
            sessionId: null,
            user: member,
          } as const
          const record = audit
            .record('user', { action: 'user:update', resourceId: userMember })
            .pipe(Effect.provideService(CurrentRequestContext, trace))
          const oldCollector: string[] = []
          const newCollector: string[] = []
          const unrelatedId = yield* record
          const [oldAuditId, oldAuditId2] = yield* Effect.gen(function* () {
            return [yield* record, yield* record] as const
          }).pipe(Effect.provideService(CurrentAuditLogCollector, oldCollector))
          const newAuditId = yield* record.pipe(
            Effect.provideService(CurrentAuditLogCollector, newCollector),
          )
          expect(oldCollector).toEqual([oldAuditId, oldAuditId2])
          expect(newCollector).toEqual([newAuditId])
          expect(new Set([...oldCollector, ...newCollector, unrelatedId]).size).toBe(4)
          const logs = yield* db.use((d) =>
            d
              .select({ id: auditLogs.id })
              .from(auditLogs)
              .where(eq(auditLogs.traceId, trace.traceId)),
          )
          expect(logs.map((row) => row.id)).toEqual(
            expect.arrayContaining([...oldCollector, ...newCollector, unrelatedId]),
          )

          yield* db.use((d) =>
            d.insert(aiToolExecutionAuditLogs).values([
              { executionId: oldExec.id, auditLogId: oldAuditId },
              { executionId: oldExec.id, auditLogId: oldAuditId2 },
              { executionId: afterExec.id, auditLogId: newAuditId },
            ]),
          )
          const auditorNoBiz = {
            ...member,
            id: userSuperAdmin,
            roles: [
              {
                ...member.roles[0]!,
                dataScope: 'CUSTOM',
                customDepartmentIds: [deptRd],
                permissions: ['ai:audit:read'] as Permission[],
              },
            ],
          } as const
          const auditor = {
            ...auditorNoBiz,
            roles: [
              {
                ...auditorNoBiz.roles[0]!,
                permissions: ['ai:audit:read', 'user:read'] as Permission[],
              },
            ],
          } as const
          const conversations = yield* asActor(
            listAuditConversations(ListAiAuditConversationsInputSchema.parse({})),
            auditor,
          )
          expect(conversations.items.map(({ id }) => id)).toEqual([id])
          const denied = yield* asActor(
            Effect.flip(listAuditMessages({ id: inaccessible.id, limit: 30 })),
            auditor,
          )
          expect(denied.status).toBe(404)

          // 欠权（缺少来源 user:read）或范围收窄（限定研发部查看 ALL 快照）的审计员必须隐藏派生消息正文、推理与 searchText
          for (const restrictedAuditor of [auditorNoBiz, auditor]) {
            const hiddenAudit = yield* asActor(
              listAuditMessages({ id, limit: 30 }),
              restrictedAuditor,
            )
            expect(ListAiAuditMessagesOutputSchema.parse(hiddenAudit).items).toEqual([
              { id: afterTransfer.id, sequence: 3, ...HIDDEN_HISTORY },
              { id: expect.any(String), sequence: 2, ...HIDDEN_HISTORY },
              { id: old.id, sequence: 1, ...HIDDEN_HISTORY },
            ])
            expect(JSON.stringify(hiddenAudit)).not.toMatch(
              /已生成的回答|敏感推理内容|敏感检索内容/,
            )
          }

          const allAuditor = withScope(auditor, 'ALL')
          const audited = yield* asActor(listAuditMessages({ id, limit: 30 }), allAuditor)
          expect(ListAiAuditMessagesOutputSchema.parse(audited).items).toEqual([
            expect.objectContaining({
              id: afterTransfer.id,
              sequence: 3,
              visibility: 'visible',
              auditLogIds: [newAuditId],
              parts: text('调岗后内容'),
            }),
            expect.objectContaining({
              sequence: 2,
              visibility: 'visible',
            }),
            expect.objectContaining({
              sequence: 1,
              visibility: 'visible',
              auditLogIds: [...oldCollector].sort(),
            }),
          ])
          const deptReaderAuditor = withScope(auditor, 'CUSTOM', [deptRd])
          yield* db.use((d) =>
            d
              .update(aiToolExecutions)
              .set({ scopeSnapshot: { kind: 'DEPT', departmentId: deptRd } })
              .where(eq(aiToolExecutions.id, oldExec.id)),
          )
          const deptAudited = yield* asActor(
            listAuditMessages({ id, limit: 30 }),
            deptReaderAuditor,
          )
          expect(ListAiAuditMessagesOutputSchema.parse(deptAudited).items).toEqual([
            { id: afterTransfer.id, sequence: 3, ...HIDDEN_HISTORY },
            expect.objectContaining({ sequence: 2, ...HIDDEN_HISTORY }),
            expect.objectContaining({
              sequence: 1,
              visibility: 'visible',
              auditLogIds: [...oldCollector].sort(),
            }),
          ])
          expect(JSON.stringify(deptAudited)).not.toContain('跨部门间接引用')

          // 策略脱敏收紧时，派生助手消息在审计视图同样统一隐藏
          const tightenedAudited = yield* asActor(
            listAuditMessages({ id, limit: 30 }),
            allAuditor,
          ).pipe(Effect.provideService(AiEnvService, { ...env, aiRedactFields: ['name'] }))
          expect(tightenedAudited.items.find((item) => item.sequence === 1)).toEqual({
            id: old.id,
            sequence: 1,
            ...HIDDEN_HISTORY,
          })

          const globalInput = ListAiAuditToolExecutionsInputSchema.parse({ pageSize: 1 })
          const firstPage = yield* asActor(listAuditToolExecutions(globalInput), allAuditor)
          expect(firstPage.items).toHaveLength(1)
          expect(firstPage.pagination.total).toBeGreaterThanOrEqual(2)
          const beyond = yield* asActor(
            listAuditToolExecutions({ ...globalInput, page: firstPage.pagination.total + 1 }),
            allAuditor,
          )
          expect(beyond.items).toHaveLength(0)
          expect(beyond.pagination.total).toBe(firstPage.pagination.total)
          const executions = ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id })
          const details = yield* asActor(listAuditToolExecutions(executions), auditor)
          expect(details.items).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                visibility: 'visible',
                id: oldExec.id,
                auditLogIds: [...oldCollector].sort(),
              }),
              HIDDEN_HISTORY,
            ]),
          )
          expect(JSON.stringify(details)).not.toContain(newAuditId)
          expect(JSON.stringify(details)).not.toContain(unrelatedId)
          const filtered = yield* asActor(
            listAuditToolExecutions({ ...executions, toolName: afterExec.toolName }),
            auditor,
          )
          expect(filtered.pagination.total).toBe(0)
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('审批停用按用户升序加锁，业务审计缺失时回滚会话撤销，提交后只断连一次', () =>
    Effect.gen(function* () {
      yield* syncClockToDatabase
      const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const db = yield* DbService
      const store = yield* SessionStoreService
      const sse = yield* SseHubService
      const [target] = yield* insertTestUsers({ name: '审批停用', username: 'approval-disable' })
      const userId = target!.id
      yield* Effect.addFinalizer(() =>
        db.use((d) => d.delete(users).where(eq(users.id, userId))).pipe(Effect.orDie),
      )
      const sessionId = randomUUID()
      yield* store.seedSession({
        id: sessionId,
        userId,
        token: randomUUID(),
        expiresAt: (yield* currentInstant).add({ hours: 1 }),
      })
      const disconnect = vi.fn<() => void>()
      sse.subscribe(userId, () => undefined, { onDisconnect: disconnect })
      const turn = yield* requestActor(submit(env, undefined, '请停用账号 ' + userId), admin)
      const card = yield* requestActor(
        proposeAiWriteTool(
          turn,
          'setUserStatus',
          { id: userId, status: 'disabled' },
          'disable',
          [],
        ),
        admin,
      )
      const revoke = vi.fn<typeof store.revokeUserSessions>((id) =>
        Effect.gen(function* () {
          expect(yield* CurrentTx).toBeDefined()
          return yield* store.revokeUserSessions(id)
        }),
      )
      const decide = requestActor(approve(card, turn.conversation.id), admin).pipe(
        Effect.provideService(SessionStoreService, { ...store, revokeUserSessions: revoke }),
      )
      const query = vi.spyOn(harness.pg, 'query')
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
      const audit = yield* AuditService
      const missing = AuditService.of({
        record: (resource, details) =>
          audit
            .record(resource, details)
            .pipe(Effect.provideService(CurrentAuditLogCollector, undefined)),
      })
      expect(
        yield* Effect.flip(decide.pipe(Effect.provideService(AuditService, missing))),
      ).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', why: '审批写入缺少同事务业务审计' })
      expect(revoke).toHaveBeenCalledExactlyOnceWith(userId)
      revoke.mockClear()
      expect(yield* store.getUserEpoch(userId)).toBe(0)
      expect(disconnect).not.toHaveBeenCalled()
      expect(yield* store.hasActiveSession(sessionId, userId)).toBe(true)
      expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(false)
      const firstLock = query.mock.calls.find(([q]) =>
        /from "user" .*for (no key )?update/i.test(q),
      )
      expect(firstLock?.[0]).toMatch(/is_super_admin.*order by "user"."id" asc for update/i)
      expect(firstLock?.[1]).toEqual(expect.arrayContaining([admin.id, userId]))
      expect((yield* decide).changed).toBe(true)
      expect((yield* decide).changed).toBe(false)
      expect(revoke).toHaveBeenCalledExactlyOnceWith(userId)
      expect(disconnect).toHaveBeenCalledTimes(1)
      expect(yield* store.getUserEpoch(userId)).toBe(1)
      expect(yield* store.hasActiveSession(sessionId, userId)).toBe(false)
      yield* turn.quota.release()
    }).pipe(Effect.scoped, Effect.provide(services()), Effect.provide(SseHubService.layer())),
  )

  it.effect('审批停用后仍使用首次查询的快照，续聊和续写共用计费上下文', () =>
    Effect.gen(function* () {
      yield* syncClockToDatabase
      const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const db = yield* DbService
      const [target] = yield* insertTestUsers({
        name: '一次性用户',
        username: 'temporary-user',
        departmentId: deptRd,
      })
      yield* Effect.addFinalizer(() =>
        db.use((d) => d.delete(users).where(eq(users.id, target!.id))).pipe(Effect.orDie),
      )
      yield* requestActor(
        Effect.gen(function* () {
          const first = yield* submit(env)
          const read = yield* executeAiReadTool(first, 'getUserDetail', { id: target!.id }, 'read')
          expect(read.card.result).toMatchObject({ status: 'active' })
          yield* finishAiChat(
            first,
            {
              parts: [read.part, ...text('当时处于启用状态')],
              searchText: '',
              sourceExecutionIds: [read.card.executionId],
              finishReason: 'stop',
              inputTokens: 1,
              outputTokens: 1,
            },
            0,
          )
          const turn = yield* submit(env, first.conversation.id, '停用用户 ' + target!.id)
          const card = yield* proposeAiWriteTool(
            turn,
            'setUserStatus',
            { id: target!.id, status: 'disabled' },
            'write',
            [read.card.executionId],
          )
          expect(card.proposal).toMatchObject({
            kind: 'update',
            changes: [{ field: 'status', before: 'active', after: 'disabled' }],
          })
          yield* finishAiChat(
            turn,
            {
              parts: [],
              searchText: '',
              sourceExecutionIds: [read.card.executionId],
              finishReason: 'tool_calls',
              inputTokens: 1,
              outputTokens: 1,
            },
            0,
          )
          const decision = yield* approve(card, first.conversation.id)
          expect(decision.execution.executionStatus).toBe('succeeded')
          expect((yield* approve(card, first.conversation.id)).changed).toBe(false)
          const receipt = yield* aiDecisionReceipt(decision)
          expect(receipt.resultSummary).toEqual({ resourceId: target!.id })
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          const page = yield* listMessages({ id: first.conversation.id, limit: 50 })
          expect(page.items.find((row) => row.id === first.assistantId)).toMatchObject({
            content: { visibility: 'visible' },
            toolCards: [{ result: { status: 'active' } }],
          })
          const next = yield* submit(env, first.conversation.id)
          expect(JSON.stringify(next.history)).toContain('当时处于启用状态')
          const continuation = yield* prepareAiContinuation(
            decision,
            receipt,
            {},
            env,
            new AbortController().signal,
          )
          for (const prepared of [next, continuation]) {
            expect(prepared.windowStats).toEqual(
              buildModelContextWindow({ ...prepared.limits, history: prepared.history })
                ?.windowStats,
            )
            expect(JSON.stringify(prepared.limits.current)).toContain('<runtime_context>')
            expect(prepared.replayStats).toMatchObject({ total: 2, hidden: 0 })
            yield* prepared.quota.release()
          }
          expect(next.sourcePathname).toBe('/system/users')
          expect(next.runtimeContextBlock).toContain(admin.username)
          expect(
            query.mock.calls.filter(([q]) =>
              /(?:from|join) "(?:user|departments|user_roles|audit_logs|roles)"/i.test(q),
            ),
          ).toHaveLength(0)
          expect(
            query.mock.calls.filter(([q]) => q.includes('from "ai_tool_executions"')).length,
          ).toBeGreaterThan(0)
        }),
        admin,
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('技能停用后隐藏旧正文、衍生消息和审计流水中的摘要', () => {
    const skill = {
      name: 'test-skill',
      description: '测试业务指引',
      requiredTools: ['queryUsers'],
      version: 'v1',
      body: '已停用的业务指引正文',
    }
    const capabilities = createFeatureAiCapabilities()
    return Effect.gen(function* () {
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(env)
          const id = turn.conversation.id
          const read = yield* executeAiReadTool(
            turn,
            'readBusinessSkill',
            { name: skill.name },
            'skill',
          )
          expect(read.modelOutput).toMatchObject({ body: skill.body })
          yield* finishAiChat(
            turn,
            {
              parts: [read.part, ...text(skill.body)],
              sourceExecutionIds: [read.part.executionId],
              inputTokens: 0,
              outputTokens: 0,
              searchText: skill.body,
              finishReason: 'stop',
            },
            0,
          )
          const history = listMessages({ id, limit: 1 })
          const audit = listAuditToolExecutions(
            ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id }),
          )
          expect(JSON.stringify(yield* history)).toContain(skill.body)
          expect(JSON.stringify(yield* audit)).toContain(skill.body)
          const upgraded = AiCapabilityRegistry.layer([
            ...capabilities,
            { skills: [{ ...skill, version: 'v2' }] },
          ])
          expect((yield* history.pipe(Effect.provide(upgraded))).items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [HIDDEN_HISTORY],
          })
          const disabled = AiCapabilityRegistry.layer(capabilities)
          expect((yield* history.pipe(Effect.provide(disabled))).items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [HIDDEN_HISTORY],
          })
          expect((yield* audit.pipe(Effect.provide(disabled))).items).toMatchObject([
            { argsJson: null, resultSummary: null },
          ])
        }),
        actor,
      )
    }).pipe(Effect.provide(services([...capabilities, { skills: [skill] }])))
  })

  it.effect('菜单诊断仅供本轮，审计保留状态且历史不保留参数、判定和模型衍生文本', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(env)
          const id = turn.conversation.id
          const input = { id: userMember, pathname: '/system/users' }
          const missing = yield* Effect.flip(
            executeAiReadTool(turn, 'diagnoseMenuAccess', input, 'no-target'),
          )
          expect(missing.code).toBe('VALIDATION_ERROR')
          // 将诊断目标放在本轮输入中。持久化的用户正文不含成员 ID，便于检测模型回放是否泄露工具参数。
          const bound = {
            ...turn,
            intent: '核对成员 ' + userMember + ' 的用户管理权限',
            suppliedIds: [userMember],
          }
          const read = yield* executeAiReadTool(bound, 'diagnoseMenuAccess', input, 'menu')
          expect(read.modelOutput).toMatchObject({ decision: 'denied' })
          expect(JSON.stringify(read.modelOutput)).not.toContain(userMember)
          expect(read.part.projectionDigest).toBe(digestAiModelProjection(null))
          const restricted = { ...actor, isSuperAdmin: false, roles: member.roles }
          const denied = yield* requestActor(
            Effect.flip(executeAiReadTool(bound, 'diagnoseMenuAccess', input, 'forbidden')),
            restricted,
          )
          expect(denied.code).toBe('FORBIDDEN')
          const stored = yield* db.use((d) =>
            d.select().from(aiToolExecutions).where(eq(aiToolExecutions.conversationId, id)),
          )
          expect(stored).toMatchObject([
            { executionStatus: 'succeeded', argsJson: {}, snapshotJson: null, resultSummary: null },
          ])
          const marker = '本轮菜单判定衍生文本'
          yield* finishAiChat(
            turn,
            {
              parts: [read.part, ...text(marker), { type: 'reasoning', text: marker }],
              sourceExecutionIds: [read.part.executionId],
              inputTokens: 0,
              outputTokens: 0,
              searchText: marker,
              finishReason: 'stop',
            },
            0,
          )
          const [answer] = yield* db.use((d) =>
            d.select().from(aiMessages).where(eq(aiMessages.id, turn.assistantId)),
          )
          expect(answer).toMatchObject({ parts: [read.part], searchText: '' })
          expect((yield* listMessages({ id, limit: 1 })).items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [HIDDEN_HISTORY],
          })
          expect((yield* listAuditMessages({ id, limit: 1 })).items[0]).toMatchObject(
            HIDDEN_HISTORY,
          )
          const audit = yield* listAuditToolExecutions(
            ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id }),
          )
          expect(audit.items).toMatchObject([
            { executionStatus: 'succeeded', argsJson: null, resultSummary: null },
          ])
          const next = yield* submit(env, id)
          expect(next.replayStats.hidden).toBe(1)
          expect(JSON.stringify(next.history)).not.toContain(marker)
          expect(JSON.stringify(next.history)).not.toContain(userMember)
          yield* finishAiChat(
            next,
            {
              parts: [],
              sourceExecutionIds: [],
              inputTokens: 0,
              outputTokens: 0,
              searchText: '',
              finishReason: 'stop',
            },
            0,
          )
        }),
        actor,
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('系统参数详情与列表在生成卡片、模型投影、快照和审计摘要之前遮蔽私有值', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const secret = 'private-sentinel'
      const safe = '[REDACTED_PRIVATE_PARAM]'
      const rows = [
        { key: 'test.ai_private', name: '测试私有', isPublic: false, value: secret },
        { key: 'test.ai_public', name: '测试公开', isPublic: true, value: 'public-sentinel' },
      ]
      yield* db.use((d) => d.insert(params).values(rows))
      yield* Effect.addFinalizer(() =>
        db
          .use((d) =>
            d.delete(params).where(
              inArray(
                params.key,
                rows.map(({ key }) => key),
              ),
            ),
          )
          .pipe(Effect.orDie),
      )
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(env)
          for (const row of rows) {
            const read = yield* executeAiReadTool(turn, 'queryParams', { key: row.key }, row.key)
            const expected = { value: row.isPublic ? row.value : safe }
            expect(read.card.result).toMatchObject(expected)
            expect(read.modelOutput).toMatchObject(expected)
          }
          const list = yield* executeAiReadTool(
            turn,
            'queryParams',
            { keyword: 'test.ai_' },
            'list',
          )
          for (const output of [list.card.result, list.modelOutput]) {
            expect(output).toMatchObject({
              items: expect.arrayContaining([
                expect.objectContaining({ key: rows[0]!.key, value: safe }),
                expect.objectContaining({ key: rows[1]!.key, value: rows[1]!.value }),
              ]),
            })
          }
          const stored = yield* db.use((d) =>
            d
              .select()
              .from(aiToolExecutions)
              .where(eq(aiToolExecutions.conversationId, turn.conversation.id)),
          )
          expect(stored).toHaveLength(3)
          expect(JSON.stringify(stored)).not.toContain(secret)
          yield* turn.quota.release()
        }),
        actor,
      )
    }).pipe(Effect.scoped, Effect.provide(services())),
  )

  it.effect('旧参数快照按公开标记重裁，私有或标记缺失时隔离衍生回答和审计明文', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const { id } = yield* conversation({
            userId: actor.id,
            departmentId: actor.departmentId,
          })
          const secret = 'old-secret'
          const safe = '[REDACTED_PRIVATE_PARAM]'
          const pub = { key: 'public', isPublic: true, value: 'public-value' }
          const hidden = { key: 'private', isPublic: false, value: secret }
          const unknown = { key: 'unknown', value: secret }
          const values = [hidden, unknown, pub, { items: [hidden, unknown, pub] }]
          const db = yield* DbService
          const ids: string[] = []
          for (const [i, cardResult] of values.entries()) {
            const msg = yield* message({
              conversationId: id,
              sequence: i + 1,
              departmentId: actor.departmentId,
            })
            // 旧模型投影不含 isPublic，详情摘要也只保留模型可见字段。
            const modelOutput = redactAiFields(cardResult, new Set(['isPublic']))
            const row = yield* execution({
              conversationId: id,
              messageId: msg.id,
              actorId: actor.id,
              departmentId: actor.departmentId,
              toolName: 'queryParams',
              toolCallId: randomUUID(),
              requiredPermission: 'param:read',
              scopeSnapshot: { kind: 'ALL' },
              snapshotJson: snapshot({
                cardResult,
                modelOutput,
                requiredReadPermissions: ['param:read'],
              }),
              resultSummary: modelOutput,
            })
            ids.push(row.id)
            const prose = i === 2 ? pub.value : secret
            yield* db.use((d) =>
              d
                .update(aiMessages)
                .set({
                  parts: [
                    {
                      ...toolPart(row.id),
                      type: 'tool-queryParams',
                      requiredReadPermission: 'param:read',
                    },
                    ...text(prose),
                  ],
                  sourceExecutionIds: [row.id],
                  searchText: prose,
                })
                .where(eq(aiMessages.id, msg.id)),
            )
          }
          const history = yield* asActor(listMessages({ id, limit: 10 }), actor)
          const audit = yield* asActor(listAuditMessages({ id, limit: 10 }), actor)
          const entries = yield* asActor(
            listAuditToolExecutions(
              ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id }),
            ),
            actor,
          )
          for (const result of [history, audit, entries]) {
            expect(JSON.stringify(result)).not.toContain(secret)
            expect(JSON.stringify(result)).toContain(pub.value)
          }
          const card = (sequence: number) =>
            history.items.find((m) => m.sequence === sequence)?.toolCards[0]
          for (const i of [0, 1]) {
            expect(card(i + 1)).toMatchObject({ result: { value: safe } })
            expect(entries.items.find((e) => 'id' in e && e.id === ids[i])).toMatchObject({
              resultSummary: { value: safe },
            })
          }
          expect(card(4)).toMatchObject({
            result: { items: [{ value: safe }, { value: safe }, pub] },
          })
          const next = yield* requestActor(submit(env, id), actor)
          expect(JSON.stringify(next.history)).not.toContain(secret)
          yield* next.quota.release()
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('角色工具同时隐藏覆盖中的权限标识，记录诊断仅当轮可见', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const protectedEnv = { ...env, aiRedactFields: ['permissions'] }
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(protectedEnv, undefined, '我能否查看用户记录 ' + userMember)
          const roleId = randomUUID()
          yield* Effect.acquireRelease(
            db.use((d) =>
              d.insert(roles).values({
                id: roleId,
                code: roleId,
                name: '投影测试',
                permissions: ['user:write'],
                scopeOverrides: [
                  { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
                ],
              }),
            ),
            () => db.use((d) => d.delete(roles).where(eq(roles.id, roleId))).pipe(Effect.orDie),
          )
          const read = yield* executeAiReadTool(turn, 'queryRoles', { id: roleId }, 'masked')
          const [stored] = yield* db.use((d) =>
            d.select().from(aiToolExecutions).where(eq(aiToolExecutions.id, read.part.executionId)),
          )
          for (const result of [read.card.result, read.modelOutput, stored?.snapshotJson]) {
            expect(JSON.stringify(result)).toContain('投影测试')
            expect(JSON.stringify(result)).not.toContain('scopeOverrides')
            expect(JSON.stringify(result)).not.toContain('user:write')
          }
          const wrongSubject = yield* Effect.flip(
            executeAiReadTool(
              turn,
              'diagnoseUserAccess',
              { id: userMember, targetUserId: userSuperAdmin, operation: 'read' },
              'reversed',
            ),
          )
          expect(wrongSubject.code).toBe('VALIDATION_ERROR')
          const diagnosis = yield* executeAiReadTool(
            turn,
            'diagnoseUserAccess',
            { id: userSuperAdmin, targetUserId: userMember, operation: 'read' },
            'diagnosis',
          )
          expect(diagnosis.modelOutput).toEqual({ allowed: true, reason: 'allowed' })
          expect(diagnosis.finalAnswer).toContain('允许查看')
          const [entry] = yield* db.use((d) =>
            d
              .select()
              .from(aiToolExecutions)
              .where(eq(aiToolExecutions.id, diagnosis.part.executionId)),
          )
          expect(entry).toMatchObject({ argsJson: {}, snapshotJson: null, resultSummary: null })
          yield* turn.quota.release()
        }).pipe(Effect.scoped, Effect.provideService(AiEnvService, protectedEnv)),
        actor,
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('全员可读时按实际展示绑定的用户复核历史，单独收窄角色权限隐藏来源', () =>
    Effect.gen(function* () {
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const reader = (department: string): AuthenticatedUser => ({
        ...actor,
        isSuperAdmin: false,
        roles: [
          ...member.roles,
          {
            id: SEED_IDS.roleDeptManager,
            code: 'scope_reader',
            permissions: ['role:read'],
            dataScope: 'CUSTOM',
            customDepartmentIds: [department],
            scopeOverrides: [],
          },
        ],
      })
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(env)
          const read = yield* executeAiReadTool(turn, 'getUserDetail', { id: userMember }, 'detail')
          expect(read.card.result).toMatchObject({ roleCodes: ['member'], departmentId: deptRd })
          yield* finishAiChat(
            turn,
            {
              parts: [read.part, ...text('成员的角色')],
              sourceExecutionIds: [read.part.executionId],
              inputTokens: 1,
              outputTokens: 1,
              searchText: '',
              finishReason: 'stop',
            },
            0,
          )
          const history = listMessages({ id: turn.conversation.id, limit: 1 })
          expect((yield* history).items[0]).toMatchObject({
            content: { visibility: 'visible' },
            toolCards: [{ result: { roleCodes: ['member'] } }],
          })
          expect((yield* asActor(history, reader(deptOps))).items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [HIDDEN_HISTORY],
          })
        }),
        reader(deptRd),
      )
    }).pipe(Effect.provide(services())),
  )

  it.effect('成功读冻结四种投影和完整权限集合，缺失目标留下失败流水', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const protectedEnv = { ...env, aiRedactFields: ['name', 'username'] }
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(protectedEnv)
          const read = yield* executeAiReadTool(
            turn,
            'getUserDetail',
            { id: userMember },
            'composite',
            { requiredReadPermissions: ['user:read', 'role:read'] },
          )
          expect(read.redactHits).toBeGreaterThan(0)
          const [entry] = yield* db.use((d) =>
            d.select().from(aiToolExecutions).where(eq(aiToolExecutions.id, read.part.executionId)),
          )
          expect(entry?.snapshotJson).toMatchObject({
            projectionVersion: 'v3',
            egressPolicyId: turn.model.egressPolicyId,
            requiredReadPermissions: ['user:read', 'role:read'],
            redactFieldsHash: digestAiModelProjection(['name', 'username']),
            modelOutput: read.modelOutput,
            modelArgs: read.modelArgs,
            cardArgs: read.card.args,
            cardResult: read.card.result,
          })
          expect(JSON.stringify(entry?.snapshotJson)).not.toContain('研发成员')
          expect(entry?.scopeSnapshot).toEqual({ kind: 'ALL' })
          const unavailable = yield* Effect.flip(
            executeAiReadTool(turn, 'getUserDetail', { id: randomUUID() }, 'missing'),
          )
          expect(unavailable.code).toBe('NOT_FOUND')
          const [failed] = yield* db.use((d) =>
            d
              .select()
              .from(aiToolExecutions)
              .where(eq(aiToolExecutions.toolCallId, `${turn.assistantId}:missing`)),
          )
          expect(failed).toMatchObject({
            executionStatus: 'failed',
            errorCode: 'NOT_FOUND',
            snapshotJson: null,
          })
          yield* finishAiChat(
            turn,
            {
              parts: [read.part],
              sourceExecutionIds: [read.part.executionId],
              inputTokens: 0,
              outputTokens: 0,
              searchText: '',
              finishReason: 'stop',
            },
            0,
          )
          const restricted = { ...actor, isSuperAdmin: false, roles: member.roles }
          const denied = yield* asActor(
            listMessages({ id: turn.conversation.id, limit: 1 }),
            restricted,
          )
          expect(denied.items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [HIDDEN_HISTORY],
          })
          const changedPolicy = {
            ...protectedEnv,
            aiModels: protectedEnv.aiModels.map((model) => ({ ...model, egressPolicyId: 'other' })),
          }
          expect(
            (yield* listMessages({ id: turn.conversation.id, limit: 1 }).pipe(
              Effect.provideService(AiEnvService, changedPolicy),
            )).items[0]?.toolCards,
          ).toEqual([HIDDEN_HISTORY])
        }),
        actor,
      ).pipe(Effect.provideService(AiEnvService, protectedEnv))
    }).pipe(Effect.provide(services())),
  )

  it.effect('分页批量回放 1、10、50 个来源，降权与调岗直接隐藏，收紧脱敏仅保留裁剪卡片', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const { id } = yield* conversation()
          const ids = []
          for (let i = 0; i < 50; i++) {
            const source = yield* message({ conversationId: id, sequence: i + 1 })
            const row = yield* execution({
              conversationId: id,
              toolCallId: String(i),
              argsJson: { toolVersion: 3, input: {} },
              messageId: source.id,
              scopeSnapshot: { kind: 'ALL' },
              snapshotJson: snapshot(),
            })
            ids.push(row.id)
            yield* db.use((d) =>
              d
                .update(aiMessages)
                .set({
                  sourceExecutionIds: [row.id],
                  parts: [
                    ...text('派生正文'),
                    { type: 'reasoning', text: '派生推理' },
                    toolPart(row.id),
                  ],
                })
                .where(eq(aiMessages.id, source.id)),
            )
          }
          const query = vi.spyOn(harness.pg, 'query')
          yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
          for (const limit of [1, 10, 50]) {
            query.mockClear()
            const result = yield* listMessages({ id, limit })
            expect(result.items).toHaveLength(limit)
            expect(result.items.every((row) => row.content.visibility === 'visible')).toBe(true)
            expect(
              query.mock.calls.filter(([q]) => q.includes('from "ai_tool_executions"')),
            ).toHaveLength(1)
            expect(
              query.mock.calls.filter(([q]) =>
                /(?:from|join) "(?:user|audit_logs|roles)"/i.test(q),
              ),
            ).toHaveLength(0)
          }
          for (const actor of [
            withScope(member, 'CUSTOM', [deptRd]),
            { ...member, departmentId: deptOps },
            { ...member, roles: [] },
          ]) {
            expect((yield* asActor(listMessages({ id, limit: 1 }), actor)).items[0]).toMatchObject({
              content: HIDDEN_HISTORY,
              toolCards: [HIDDEN_HISTORY],
            })
          }
          const scoped = withScope(member, 'CUSTOM', [deptRd])
          const last = ids.at(-1)!
          for (const [scope, visible] of [
            [{ kind: 'DEPT_SET', departmentIds: [deptRd, deptOps] }, false],
            [{ kind: 'DEPT_SET', departmentIds: [] }, true],
            [null, false],
          ] as const) {
            yield* db.use((d) =>
              d
                .update(aiToolExecutions)
                .set({
                  scopeSnapshot: scope && {
                    kind: scope.kind,
                    departmentIds: [...scope.departmentIds],
                  },
                })
                .where(eq(aiToolExecutions.id, last)),
            )
            expect(
              (yield* asActor(listMessages({ id, limit: 1 }), scoped)).items[0]?.content.visibility,
            ).toBe(visible ? 'visible' : 'hidden')
          }
          yield* db.use((d) =>
            d
              .update(aiToolExecutions)
              .set({ scopeSnapshot: { kind: 'SELF' } })
              .where(eq(aiToolExecutions.id, last)),
          )
          const tightened = { ...env, aiRedactFields: ['name'] }
          const clipped = yield* listMessages({ id, limit: 1 }).pipe(
            Effect.provideService(AiEnvService, tightened),
          )
          expect(clipped.items[0]).toMatchObject({
            content: HIDDEN_HISTORY,
            toolCards: [{ result: { status: 'active' } }],
          })
          expect(JSON.stringify(clipped)).not.toContain('冻结的姓名')
          const next = yield* requestActor(submit(tightened, id), member).pipe(
            Effect.provideService(AiEnvService, tightened),
          )
          expect(next.replayStats.redactMismatch).toBeGreaterThan(0)
          expect(next.windowStats.hiddenSources).toBe(next.replayStats.total)
          expect(next.history).toEqual([])
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.provideService(CurrentActor, member), Effect.provide(services())),
  )

  it.effect('路由未经授权时省略页面，动态预算预检生效', () =>
    harness
      .runInRollbackTx(() =>
        Effect.scoped(
          requestActor(
            Effect.gen(function* () {
              const message = { id: randomUUID(), text: '你好' }
              const prepare = (
                extra: Partial<
                  Extract<Parameters<typeof prepareAiChat>[0], { trigger: 'submit-message' }>
                >,
              ) =>
                prepareAiChat(
                  {
                    trigger: 'submit-message',
                    message: { ...message, id: randomUUID() },
                    ...extra,
                  },
                  env,
                  new AbortController().signal,
                )
              const authorized = yield* prepare({ routeContext: { pathname: '/system/users' } })
              expect(authorized.sourcePathname).toBe('/system/users')
              expect(authorized.runtimeContextBlock).toContain('/system/users')
              yield* authorized.quota.release()
              const forbidden = yield* prepare({ routeContext: { pathname: '/system/roles' } })
              expect(forbidden.sourcePathname).toBeNull()
              expect(forbidden.runtimeContextBlock).not.toContain('/system/roles')
              yield* forbidden.quota.release()
              const minimal = {
                ...forbidden.limits,
                current: {
                  messages: [{ role: 'user' as const, content: message.text }],
                  sourceIds: [],
                },
                maxInputTokens: 100,
                history: [],
              }
              expect(buildModelContextWindow(minimal)).not.toBeNull()
              expect(
                yield* Effect.flip(
                  prepareAiChat(
                    { trigger: 'submit-message', message },
                    { ...env, AI_CONTEXT_MAX_TOKENS: 100 },
                    new AbortController().signal,
                  ),
                ),
              ).toMatchObject({ code: 'VALIDATION_ERROR' })
            }),
            member,
          ),
        ),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('缺失冻结提案或快照的审批单与旧读记录一律隐藏并拒绝确认', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
          yield* requestActor(
            Effect.gen(function* () {
              const db = yield* DbService
              const turn = yield* submit(env, undefined, '请创建并保存系统公告草稿')
              const id = turn.conversation.id
              const card = yield* proposeAiWriteTool(
                turn,
                'createNoticeDraft',
                { title: '残缺单', content: '内容' },
                'missing-snapshot',
                [],
              )
              yield* db.use((d) =>
                d
                  .update(aiToolExecutions)
                  .set({ proposalJson: null, snapshotJson: null, scopeSnapshot: null })
                  .where(eq(aiToolExecutions.id, card.executionId)),
              )
              expect((yield* getConversation(id)).pendingApprovals).toEqual([HIDDEN_HISTORY])
              expect((yield* listMessages({ id, limit: 1 })).items[0]?.toolCards).toEqual([
                HIDDEN_HISTORY,
              ])
              expect(yield* Effect.flip(approve(card, id))).toMatchObject({
                status: 409,
                code: 'CONFLICT',
              })
              const legacy = yield* execution({
                conversationId: id,
                messageId: turn.assistantId,
                actorId: actor.id,
                departmentId: actor.departmentId,
                toolCallId: 'legacy-read',
              })
              yield* db.use((d) =>
                d
                  .update(aiMessages)
                  .set({ parts: [toolPart(legacy.id)], sourceExecutionIds: [legacy.id] })
                  .where(eq(aiMessages.id, turn.assistantId)),
              )
              expect((yield* listMessages({ id, limit: 1 })).items[0]).toMatchObject({
                content: HIDDEN_HISTORY,
                toolCards: [HIDDEN_HISTORY],
              })
            }),
            actor,
          )
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.live.skipIf(!pgUrl)('PostgreSQL 审批等待操作者角色变更提交，撤权后不创建字典项', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      const userId = randomUUID()
      const roleId = randomUUID()
      const dictTypeId = randomUUID()
      yield* Effect.addFinalizer(() =>
        db
          .withTransaction(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d.delete(aiConversations).where(eq(aiConversations.userId, userId)),
              )
              yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, userId)))
              yield* db.use((d) => d.delete(users).where(eq(users.id, userId)))
              yield* db.use((d) => d.delete(roles).where(eq(roles.id, roleId)))
              yield* db.use((d) => d.delete(dictTypes).where(eq(dictTypes.id, dictTypeId)))
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* db.use((d) =>
        d.insert(users).values({ id: userId, name: '测试操作者', username: userId }),
      )
      yield* db.use((d) =>
        d.insert(roles).values({
          id: roleId,
          code: roleId,
          name: '测试写入',
          dataScope: 'ALL',
          permissions: ['ai:use', 'ai:mutate', 'dict:read', 'dict:write'],
        }),
      )
      yield* db.use((d) => d.insert(userRoles).values({ userId, roleId }))
      yield* db.use((d) =>
        d.insert(dictTypes).values({ id: dictTypeId, name: '并发撤权', code: dictTypeId }),
      )
      const actor = (yield* loadPrincipalFromDb(userId, true))!
      const turn = yield* requestActor(
        submit(
          env,
          undefined,
          '/tool upsertDictItem ' + JSON.stringify({ dictTypeId, value: 'new', label: '新增项' }),
        ),
        actor,
      )
      const card = yield* requestActor(
        proposeAiWriteTool(
          turn,
          'upsertDictItem',
          {
            dictTypeId,
            value: 'new',
            label: '新增项',
          },
          'dict',
          [],
        ),
        actor,
      )
      yield* turn.quota.release()
      const start = yield* Deferred.make<void>()
      const pid = yield* Deferred.make<number>()
      const approving = yield* Effect.forkChild(
        db
          .withTransaction(
            Effect.gen(function* () {
              const [row] = yield* db.executeRows<{ pid: number }>(
                sql`select pg_backend_pid() as pid`,
              )
              yield* Deferred.succeed(pid, row!.pid)
              yield* Deferred.await(start)
              return yield* requestActor(approve(card, turn.conversation.id), actor)
            }),
          )
          .pipe(Effect.flip),
      )
      const waiter = yield* Deferred.await(pid)
      yield* db.withTransaction(
        Effect.gen(function* () {
          yield* db.use((d) =>
            d
              .update(roles)
              .set({ permissions: ['ai:use', 'ai:mutate', 'dict:read'] })
              .where(eq(roles.id, roleId)),
          )
          yield* Deferred.succeed(start, undefined)
          for (let attempt = 0; attempt < 100; attempt++) {
            const [lock] = yield* db.executeRows<{ blocked: boolean }>(
              sql`select pg_backend_pid() = any(pg_blocking_pids(${waiter})) as blocked`,
            )
            if (lock?.blocked) {
              return
            }
            yield* db.executeRows(sql`select pg_sleep(0.01)`)
          }
          return yield* Effect.die(new Error('审批未等待操作者角色行锁'))
        }),
      )
      expect(yield* Fiber.join(approving)).toMatchObject({ code: 'FORBIDDEN', status: 403 })
      expect(
        yield* db.use((d) =>
          d.select().from(dictItems).where(eq(dictItems.dictTypeId, dictTypeId)),
        ),
      ).toEqual([])
      const [row] = yield* db.use((d) =>
        d.select().from(aiToolExecutions).where(eq(aiToolExecutions.id, card.executionId)),
      )
      expect(row).toMatchObject({ approvalStatus: 'pending', executionStatus: 'pending' })
    }).pipe(Effect.scoped, Effect.provide(services(undefined, DbService.layerPostgres(pgUrl!)))),
  )

  it.effect('冻结用户、参数与字典更新前值，目标漂移和新增值冲突逐单回滚', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          yield* requestActor(
            Effect.gen(function* () {
              const db = yield* DbService
              const turn = yield* submit(env)
              // 冻结多张卡，便于在同一事务内分别制造目标漂移。每次调用都给出独立的明确请求。
              const propose = (name: string, args: unknown) =>
                proposeAiWriteTool(
                  { ...turn, intent: '/tool ' + name + ' ' + JSON.stringify(args) },
                  name,
                  args,
                  randomUUID(),
                  [],
                )
              const [item] = yield* db.use((d) =>
                d
                  .select()
                  .from(dictItems)
                  .where(eq(dictItems.dictTypeId, SEED_IDS.dictUserStatus))
                  .limit(1),
              )
              const user = yield* propose('setUserStatus', { id: userMember, status: 'disabled' })
              const param = yield* propose('updateSystemParam', {
                key: 'sys.site_name',
                value: '待审批站名',
              })
              const dictUpdate = yield* propose('upsertDictItem', {
                id: item!.id,
                label: '待审批标签',
              })
              const dictCreate = yield* propose('upsertDictItem', {
                dictTypeId: SEED_IDS.dictUserStatus,
                value: 'new-value',
                label: '新增项',
              })
              expect(param.proposal).toMatchObject({
                kind: 'update',
                changes: [{ field: 'value', after: '待审批站名' }],
                precondition: { expectedValues: { description: expect.anything() } },
              })
              expect(dictUpdate.proposal).toMatchObject({
                kind: 'update',
                changes: [{ field: 'label', before: item!.label, after: '待审批标签' }],
              })
              expect(dictCreate.proposal).toMatchObject({
                kind: 'create',
                previewFields: expect.arrayContaining([
                  { field: 'label', label: '标签', value: '新增项' },
                ]),
              })
              yield* db.use((d) =>
                d.update(users).set({ status: 'disabled' }).where(eq(users.id, userMember)),
              )
              yield* db.use((d) =>
                d
                  .update(params)
                  .set({ description: '审批期间变更' })
                  .where(eq(params.key, 'sys.site_name')),
              )
              yield* db.use((d) =>
                d
                  .update(dictItems)
                  .set({ label: '审批期间变更' })
                  .where(eq(dictItems.id, item!.id)),
              )
              yield* db.use((d) =>
                d.insert(dictItems).values({
                  dictTypeId: SEED_IDS.dictUserStatus,
                  value: 'new-value',
                  label: '已被创建',
                }),
              )
              for (const card of [user, param, dictUpdate, dictCreate]) {
                expect(yield* Effect.flip(approve(card, turn.conversation.id))).toMatchObject({
                  status: 409,
                  message: '目标数据已变更，请重新发起审批以核对最新差异',
                })
                const [stored] = yield* db.use((d) =>
                  d
                    .select()
                    .from(aiToolExecutions)
                    .where(eq(aiToolExecutions.id, card.executionId)),
                )
                expect(stored).toMatchObject({
                  approvalStatus: 'pending',
                  executionStatus: 'pending',
                })
              }
              const [unchanged] = yield* db.use((d) =>
                d.select().from(params).where(eq(params.key, 'sys.site_name')),
              )
              expect(unchanged?.value).not.toBe('待审批站名')
              expect(
                yield* db.use((d) =>
                  d
                    .select()
                    .from(aiToolExecutionAuditLogs)
                    .where(eq(aiToolExecutionAuditLogs.executionId, param.executionId)),
                ),
              ).toHaveLength(0)
              const clean = yield* propose('updateSystemParam', {
                key: 'sys.site_name',
                value: '新站名',
              })
              yield* db.use((d) =>
                d.update(users).set({ name: '无关更改' }).where(eq(users.id, userMember)),
              )
              const decision = yield* approve(clean, turn.conversation.id)
              expect(decision.changed).toBe(true)
              expect((yield* approve(clean, turn.conversation.id)).changed).toBe(false)
            }),
            admin,
          )
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('页面凭证只保存权限与路由；读权撤销、传递环和缺失触发消息阻断审批', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const db = yield* DbService
          const base: Permission[] = [
            'ai:use',
            'ai:mutate',
            'notice:read',
            'notice:write',
            'export:create',
            'export:read',
          ]
          const permissions: Permission[] = [...base, 'audit:read']
          const principal = Effect.fnUntraced(function* (grants: Permission[]) {
            yield* db.use((d) =>
              d
                .update(roles)
                .set({ permissions: grants, dataScope: 'ALL' })
                .where(eq(roles.id, roleMember)),
            )
            return (yield* loadPrincipalFromDb(userMember))!
          })
          const actor = yield* principal(permissions)
          const turn = yield* requestActor(
            submit(env, undefined, '请创建并保存系统公告草稿'),
            actor,
          )
          const origin = {
            pathname: '/system/audit-logs',
            field: 'filters',
            activeFilters: { secret: '页面私密值' },
          } as const
          const pageId = yield* requestActor(
            recordAiPageReadCredential(turn, origin, 'page'),
            actor,
          )
          const [page] = yield* db.use((d) =>
            d.select().from(aiToolExecutions).where(eq(aiToolExecutions.id, pageId)),
          )
          expect(page?.snapshotJson).toMatchObject({
            requiredReadPermissions: ['audit:read'],
            modelOutput: { pathname: origin.pathname, field: 'filters' },
          })
          expect(JSON.stringify(page)).not.toContain('页面私密值')
          const first = yield* requestActor(
            proposeAiWriteTool(
              turn,
              'createNoticeDraft',
              { title: '页面推导草稿', content: '内容' },
              'notice',
              [pageId],
            ),
            actor,
          )
          expect(first.proposal).toMatchObject({
            kind: 'create',
            target: { resourceType: 'notice' },
          })
          // 旧会话允许两张待审批卡片互相依赖。用升级前只有文本的提问保留该回归，
          // 再通过真实的新一轮导出意图创建第二张卡，不复用公告操作号。
          expect(turn.chatSource).toBeDefined()
          yield* db.use((d) =>
            d
              .update(aiMessages)
              .set({ parts: [{ type: 'text', text: turn.intent }] })
              .where(eq(aiMessages.id, turn.chatSource!.source)),
          )
          const second = yield* requestActor(
            submit(env, turn.conversation.id, '/tool createExportJob {"jobType":"audit_logs"}'),
            actor,
          )
          expect(second.chatSource?.source).not.toBe(turn.chatSource?.source)
          const job = yield* requestActor(
            proposeAiWriteTool(second, 'createExportJob', { jobType: 'audit_logs' }, 'export', [
              first.executionId,
            ]),
            actor,
          )
          expect(job.proposal).toMatchObject({
            kind: 'create',
            target: { resourceType: 'export_job' },
          })
          const denied = yield* principal(base)
          for (const card of [first, job]) {
            expect(
              yield* requestActor(Effect.flip(approve(card, turn.conversation.id)), denied),
            ).toMatchObject({ status: 403 })
          }
          const unread = yield* principal(base.filter((p) => p !== 'notice:read'))
          expect(
            yield* requestActor(
              Effect.flip(
                proposeAiWriteTool(
                  turn,
                  'createNoticeDraft',
                  { title: '不得创建', content: '内容' },
                  'no-read',
                  [],
                ),
              ),
              unread,
            ),
          ).toMatchObject({ status: 403 })
          yield* principal(permissions)
          yield* db.use((d) =>
            d.update(roles).set({ dataScope: 'DEPT_ONLY' }).where(eq(roles.id, roleMember)),
          )
          const narrower = (yield* loadPrincipalFromDb(userMember))!
          expect(
            yield* requestActor(Effect.flip(approve(first, turn.conversation.id)), narrower),
          ).toMatchObject({ status: 403 })
          yield* principal(permissions)
          const tightened = { ...env, aiRedactFields: ['actorName'] }
          expect(
            yield* requestActor(Effect.flip(approve(first, turn.conversation.id)), actor).pipe(
              Effect.provideService(AiEnvService, tightened),
            ),
          ).toMatchObject({ status: 403 })
          for (const sourceExecutionIds of [[job.executionId], [randomUUID()], null]) {
            yield* db.use((d) =>
              d
                .update(aiMessages)
                .set({ sourceExecutionIds })
                .where(eq(aiMessages.id, turn.assistantId)),
            )
            expect(
              yield* requestActor(Effect.flip(approve(job, turn.conversation.id)), actor),
            ).toMatchObject({ status: 403 })
          }
          yield* db.use((d) =>
            d
              .update(aiToolExecutions)
              .set({ messageId: null })
              .where(eq(aiToolExecutions.id, first.executionId)),
          )
          expect(
            yield* requestActor(Effect.flip(approve(job, turn.conversation.id)), actor),
          ).toMatchObject({ status: 403 })
          expect(
            yield* db.use((d) => d.select().from(notices).where(eq(notices.title, '页面推导草稿'))),
          ).toHaveLength(0)
          expect(
            yield* db.use((d) =>
              d.select().from(exportJobs).where(eq(exportJobs.jobType, 'audit_logs')),
            ),
          ).toHaveLength(0)
          const failure = {
            toolName: 'createNoticeDraft',
            callId: 'bad-args',
            riskTier: 'write',
            requiredPermission: 'notice:write',
            errorCode: 'INVALID_INPUT',
          } as const
          yield* requestActor(recordAiFailedToolExecution(turn, failure), actor)
          yield* requestActor(recordAiFailedToolExecution(turn, failure), actor)
          const failed = yield* db.use((d) =>
            d
              .select()
              .from(aiToolExecutions)
              .where(eq(aiToolExecutions.toolCallId, `${turn.assistantId}:bad-args`)),
          )
          expect(failed).toMatchObject([{ executionStatus: 'failed', errorCode: 'INVALID_INPUT' }])
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('普通审批在服务入口也按业务目标拒绝同轮重入和跨轮重发', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          yield* requestActor(
            Effect.gen(function* () {
              const request = '创建公告草稿，标题为例会，正文为周三'
              const first = yield* submit(env, undefined, request)
              const write = (turn: typeof first) =>
                proposeAiWriteTool(
                  turn,
                  'createNoticeDraft',
                  { title: '例会', content: '周三' },
                  randomUUID(),
                  [],
                )
              const original = yield* write(first)
              expect((yield* Effect.flip(write(first))).code).toBe('CONFLICT')
              yield* finishAiChat(
                first,
                {
                  parts: [],
                  searchText: '',
                  sourceExecutionIds: [],
                  finishReason: 'tool_calls',
                  inputTokens: 1,
                  outputTokens: 1,
                },
                0,
              )
              const id = first.conversation.id
              const repeated = yield* submit(env, id, request + '。')
              expect(repeated.repeatedApproval).toBe(true)
              expect((yield* Effect.flip(write(repeated))).code).toBe('CONFLICT')
              const rows = yield* (yield* DbService).use((db) =>
                db
                  .select({ id: aiToolExecutions.id })
                  .from(aiToolExecutions)
                  .where(eq(aiToolExecutions.conversationId, id)),
              )
              expect(rows).toEqual([{ id: original.executionId }])
              yield* repeated.quota.release()
            }),
            admin,
          )
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('失败导出缺少类型时审计隐藏载荷、审批返回冲突，同会话合法导出仍可批准', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const turn = yield* requestActor(
            submit(env, undefined, '/tool createExportJob {"jobType":"dicts"}'),
            admin,
          )
          const id = turn.conversation.id
          const failed = yield* requestActor(
            recordAiFailedToolExecution(turn, {
              toolName: 'createExportJob',
              callId: 'bad',
              requiredPermission: 'export:create',
              riskTier: 'write',
              errorCode: 'INVALID_INPUT',
            }),
            admin,
          )
          expect(failed).toBeTruthy()
          const card = yield* requestActor(
            proposeAiWriteTool(turn, 'createExportJob', { jobType: 'dicts' }, 'valid', []),
            admin,
          )
          const audit = yield* asActor(
            listAuditToolExecutions(
              ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id }),
            ),
            admin,
          )
          expect(audit.items.find((row) => 'id' in row && row.id === failed)).toMatchObject({
            proposal: null,
            argsJson: null,
            resultSummary: null,
          })
          expect(
            audit.items.find((row) => 'id' in row && row.id === card.executionId),
          ).toMatchObject({
            proposal: { kind: 'create' },
            argsJson: { jobType: 'dicts' },
          })
          const messages = yield* asActor(listAuditMessages({ id, limit: 1 }), admin)
          expect(JSON.stringify(messages)).not.toContain(failed!)
          expect(JSON.stringify(messages)).toContain(card.executionId)
          expect(
            yield* Effect.flip(requestActor(approve({ executionId: failed! }, id), admin)),
          ).toMatchObject({ code: 'CONFLICT', status: 409 })
          expect((yield* requestActor(approve(card, id), admin)).execution.executionStatus).toBe(
            'succeeded',
          )
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('用户导出预览后仅扩大创建权限的范围，旧确认不能增加导出行', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .update(roles)
              .set({
                permissions: ['ai:use', 'ai:mutate', 'export:create', 'export:read', 'user:read'],
                dataScope: 'ALL',
                scopeOverrides: [
                  { permission: 'export:create', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
                ],
              })
              .where(eq(roles.id, roleMember)),
          )
          const before = (yield* loadPrincipalFromDb(userMember, true))!
          const args = { jobType: 'users', filters: { status: 'active' } }
          const turn = yield* requestActor(
            submit(env, undefined, '/tool createExportJob ' + JSON.stringify(args)),
            before,
          )
          const card = yield* requestActor(
            proposeAiWriteTool(turn, 'createExportJob', args, 'prepare', []),
            before,
          )
          yield* db.use((d) =>
            d.update(roles).set({ scopeOverrides: [] }).where(eq(roles.id, roleMember)),
          )
          const expanded = (yield* loadPrincipalFromDb(userMember, true))!
          const denied = yield* Effect.flip(
            requestActor(approve(card, turn.conversation.id), expanded),
          )
          expect(denied.code).toBe('CONFLICT')
          const rows = yield* db.use((d) =>
            d.$count(exportJobs, eq(exportJobs.ownerId, userMember)),
          )
          expect(rows).toBe(0)
          yield* turn.quota.release()
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('用户导出按原卡查账，只有生成文件后才报告成功，状态不进入快照', () =>
    Effect.gen(function* () {
      yield* syncClockToDatabase
      const db = yield* DbService
      const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
      yield* requestActor(
        Effect.gen(function* () {
          const turn = yield* submit(env, undefined, '请导出启用用户 CSV')
          const conversationId = turn.conversation.id
          const card = yield* proposeAiWriteTool(
            turn,
            'createExportJob',
            { jobType: 'users', format: 'csv', filters: { status: 'active' } },
            'request',
            [],
          )
          yield* turn.quota.release()
          const approved = yield* approve(card, conversationId)
          expect((yield* approve(card, conversationId)).changed).toBe(false)
          const receipt = yield* aiDecisionReceipt(approved)
          const { resourceId: id } = z.object({ resourceId: z.uuid() }).parse(receipt.resultSummary)
          const check = Effect.fnUntraced(function* () {
            const query = yield* submit(env, conversationId, '核实用户导出任务 ' + id + ' 的进度')
            const read = (target: string) =>
              executeAiReadTool(query, 'getExportStatus', { id: target }, randomUUID())
            expect((yield* Effect.flip(read(randomUUID()))).code).toBe('VALIDATION_ERROR')
            const ticket = { ...query, intent: '核实工单 ' + id + ' 的用户导出任务进度' }
            const rejected = yield* Effect.flip(
              executeAiReadTool(ticket, 'getExportStatus', { id }, randomUUID()),
            )
            expect(rejected.code).toBe('VALIDATION_ERROR')
            const result = yield* read(id)
            const [stored] = yield* db.use((d) =>
              d
                .select()
                .from(aiToolExecutions)
                .where(eq(aiToolExecutions.id, result.part.executionId)),
            )
            expect(stored).toMatchObject({ argsJson: {}, snapshotJson: null, resultSummary: null })
            yield* query.quota.release()
            return result
          })
          const waiting = yield* check()
          expect(waiting.modelOutput).toEqual({ jobType: 'users', state: 'pending' })
          expect(waiting.finalAnswer).toContain('尚未生成')
          const run = yield* executeExportJob({ exportJobId: id, protocolVersion: 1 }, 'first')
          expect(run.outcome).toBe('succeeded')
          expect(run.resourceId).toBeTruthy()
          const replay = yield* executeExportJob({ exportJobId: id, protocolVersion: 1 }, 'retry')
          expect(replay.outcome).toBe('skipped')
          const done = yield* check()
          expect(done.modelOutput).toEqual({ jobType: 'users', state: 'succeeded' })
          expect(done.finalAnswer).toContain('已生成')
          expect(JSON.stringify(done.card)).not.toContain(run.resourceId!)
          const logs = yield* db.use((d) =>
            d.select().from(auditLogs).where(eq(auditLogs.resourceId, id)),
          )
          expect(logs.map((row) => row.action).sort()).toEqual(['export:complete', 'export:create'])
        }),
        admin,
      )
    }).pipe(
      Effect.provide(CsvService.layer),
      Effect.provide(services()),
      Effect.provide(SseHubService.layer()),
    ),
  )

  it.effect('公告和导出在审批事务内复核会话锚点，调岗后两张卡返回冲突', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const db = yield* DbService
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const turn = yield* requestActor(
            submit(env, undefined, '请创建并保存系统公告草稿'),
            admin,
          )
          const notice = yield* requestActor(
            proposeAiWriteTool(
              turn,
              'createNoticeDraft',
              { title: '待确认公告', content: '内容' },
              'notice',
              [],
            ),
            admin,
          )
          // 新协议拒绝在同一操作上提交第二张卡，即使调用号和工具都不同。
          const intent = '/tool createExportJob {"jobType":"users"}'
          const proposeExport = (source: typeof turn) =>
            proposeAiWriteTool(source, 'createExportJob', { jobType: 'users' }, 'export', [])
          expect(
            yield* requestActor(Effect.flip(proposeExport({ ...turn, intent })), admin),
          ).toMatchObject({ code: 'CONFLICT', params: { resource: 'AI 审批' } })
          // 保留历史会话中两张并存卡片的调岗校验，旧请求只有文本，没有操作号。
          expect(turn.chatSource).toBeDefined()
          yield* db.use((d) =>
            d
              .update(aiMessages)
              .set({ parts: [{ type: 'text', text: turn.intent }] })
              .where(eq(aiMessages.id, turn.chatSource!.source)),
          )
          const second = yield* requestActor(submit(env, turn.conversation.id, intent), admin)
          const cards = [notice, yield* requestActor(proposeExport(second), admin)]
          yield* setUserDepartment(userSuperAdmin, deptOps)
          const moved = (yield* loadPrincipalFromDb(userSuperAdmin))!
          for (const card of cards) {
            expect(
              yield* requestActor(Effect.flip(approve(card, turn.conversation.id)), moved),
            ).toMatchObject({ status: 409 })
            const [row] = yield* db.use((d) =>
              d.select().from(aiToolExecutions).where(eq(aiToolExecutions.id, card.executionId)),
            )
            expect(row?.executionStatus).toBe('pending')
          }
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('审计跨人查看流水，Diff 受业务读权、目标范围和当前脱敏策略约束', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const turn = yield* requestActor(submit(env, undefined, '停用用户 ' + userMember), admin)
          const card = yield* requestActor(
            proposeAiWriteTool(
              turn,
              'setUserStatus',
              { id: userMember, status: 'disabled' },
              'write',
              [],
            ),
            admin,
          )
          const listing = listAuditToolExecutions(
            ListAiAuditToolExecutionsInputSchema.parse({ conversationId: turn.conversation.id }),
          )
          const audit = {
            ...member,
            roles: [{ ...member.roles[0]!, permissions: ['ai:audit:read'] as Permission[] }],
          }
          expect((yield* asActor(listing, audit)).items).toMatchObject([
            { id: card.executionId, proposal: null, argsJson: null },
          ])
          const reader = {
            ...audit,
            roles: [
              { ...audit.roles[0]!, permissions: ['ai:audit:read', 'user:read'] as Permission[] },
            ],
          }
          expect((yield* asActor(listing, reader)).items).toMatchObject([
            { proposal: { kind: 'update', changes: [{ field: 'status', after: 'disabled' }] } },
          ])
          const clipped = yield* asActor(listing, reader).pipe(
            Effect.provideService(AiEnvService, {
              ...env,
              aiRedactFields: ['username', 'name', 'status'],
            }),
          )
          expect(clipped.items).toMatchObject([
            { proposal: { kind: 'update', changes: [], precondition: { expectedValues: {} } } },
          ])
          expect(JSON.stringify(clipped)).not.toContain('研发成员')
          expect(JSON.stringify(clipped)).not.toContain('disabled')
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('审计只读流水按当前业务读权、数据范围与脱敏策略重裁参数与结果', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const { id } = yield* conversation()
          const row = yield* execution({
            conversationId: id,
            toolCallId: 'read-audit',
            toolName: 'getUserDetail',
            riskTier: 'read',
            requiredPermission: 'user:read',
            scopeSnapshot: { kind: 'ALL' },
            argsJson: { id: userMember, username: 'audit-args-sentinel' },
            resultSummary: { name: '研发成员', status: 'active' },
            snapshotJson: snapshot({ requiredReadPermissions: ['user:read'] }),
          })
          const oldFilter = yield* execution({
            conversationId: id,
            toolCallId: 'legacy-role-filter',
            argsJson: { toolVersion: 2, input: {} },
            scopeSnapshot: { kind: 'ALL' },
            snapshotJson: snapshot(),
          })
          const roleFilter = yield* execution({
            conversationId: id,
            toolCallId: 'role-filter',
            argsJson: { toolVersion: 3, input: {} },
            scopeSnapshot: { kind: 'ALL' },
            snapshotJson: snapshot({ requiredReadPermissions: ['user:read', 'role:read'] }),
          })
          const legacy = yield* execution({
            conversationId: id,
            toolCallId: 'read-legacy',
            toolName: 'getUserDetail',
            riskTier: 'read',
            requiredPermission: 'user:read',
            argsJson: { id: userMember },
            resultSummary: { status: 'active' },
          })
          const listing = listAuditToolExecutions(
            ListAiAuditToolExecutionsInputSchema.parse({ conversationId: id }),
          )
          const withPermissions = (permissions: Permission[]) => ({
            ...member,
            roles: [{ ...member.roles[0]!, permissions }],
          })
          const denied = yield* asActor(listing, withPermissions(['ai:audit:read']))
          expect(denied.items).toMatchObject(
            expect.arrayContaining([
              expect.objectContaining({ id: row.id, argsJson: null, resultSummary: null }),
            ]),
          )
          expect(JSON.stringify(denied)).not.toContain('audit-args-sentinel')
          const reader = withPermissions(['ai:audit:read', 'user:read'])
          const visible = yield* asActor(listing, reader)
          expect(
            visible.items.find((item) => 'id' in item && item.id === oldFilter.id),
          ).toMatchObject({
            argsJson: null,
            resultSummary: null,
          })
          const globalReader = withPermissions(['ai:audit:read', 'user:read', 'role:read'])
          const full = yield* asActor(listing, globalReader)
          expect(full.items.find((item) => 'id' in item && item.id === oldFilter.id)).toMatchObject(
            {
              argsJson: null,
              resultSummary: null,
            },
          )
          expect(
            full.items.find((item) => 'id' in item && item.id === roleFilter.id),
          ).toMatchObject({ argsJson: { toolVersion: 3, input: {} } })
          const restricted = yield* asActor(listing, {
            ...globalReader,
            roles: [
              {
                ...globalReader.roles[0]!,
                scopeOverrides: [
                  { permission: 'role:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
                ],
              },
            ],
          })
          expect(
            restricted.items.find((item) => 'id' in item && item.id === roleFilter.id),
          ).toMatchObject({
            argsJson: null,
            resultSummary: null,
          })
          expect(visible.items).toMatchObject(
            expect.arrayContaining([
              expect.objectContaining({
                id: row.id,
                argsJson: { id: userMember, username: 'audit-args-sentinel' },
                resultSummary: { name: '研发成员', status: 'active' },
              }),
            ]),
          )
          // 缺少范围快照或执行快照的流水对包括超管在内的所有审计员一律隐藏载荷。
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          for (const viewer of [reader, admin]) {
            const view = yield* asActor(listing, viewer)
            expect(view.items.find((item) => 'id' in item && item.id === legacy.id)).toMatchObject({
              argsJson: null,
              resultSummary: null,
            })
          }
          const tightened = yield* asActor(listing, reader).pipe(
            Effect.provideService(AiEnvService, { ...env, aiRedactFields: ['name', 'username'] }),
          )
          expect(tightened.items.find((item) => 'id' in item && item.id === row.id)).toMatchObject({
            argsJson: { id: userMember },
            resultSummary: { status: 'active' },
          })
          expect(JSON.stringify(tightened)).not.toContain('研发成员')
          expect(JSON.stringify(tightened)).not.toContain('audit-args-sentinel')
          const narrowed = yield* asActor(listing, withScope(reader, 'CUSTOM', [deptRd]))
          const fullAuditOnly = yield* asActor(listing, {
            ...reader,
            roles: [
              {
                ...reader.roles[0]!,
                scopeOverrides: [
                  { permission: 'user:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
                ],
              },
            ],
          })
          expect(
            fullAuditOnly.items.find((item) => 'id' in item && item.id === row.id),
          ).toMatchObject({
            visibility: 'visible',
            argsJson: null,
            resultSummary: null,
          })
          expect(narrowed.items.find((item) => 'id' in item && item.id === row.id)).toMatchObject({
            visibility: 'visible',
            argsJson: null,
            resultSummary: null,
          })
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('角色人数与详情、筛选和成员列表按授权归属判断，兼职不暴露主部门的账号授权', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const db = yield* DbService
          const id = randomUUID()
          const roleId = randomUUID()
          const reader = withScope(
            {
              ...member,
              roles: [{ ...member.roles[0]!, permissions: ['user:read', 'role:read'] }],
            },
            'CUSTOM',
            [deptRd],
          )
          yield* insertTestUsers({ id, name: '兼职成员', username: 'role_scope' })
          yield* db.use((d) =>
            d.insert(roles).values({
              id: roleId,
              name: '兼职读者',
              code: 'part_time_reader',
              permissions: ['user:read'],
              dataScope: 'SELF_ONLY',
            }),
          )
          const grant = { userId: id, roleId }
          yield* db.use((d) => d.insert(userRoles).values(grant))
          const count = Effect.gen(function* () {
            const result = yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_role' }), reader)
            return result.items.find((item) => item.key === roleId)?.count ?? 0
          })
          expect(yield* count).toBe(0)
          yield* setUserDepartments(id, deptOps, [deptOps, deptRd])
          const check = Effect.fnUntraced(function* (total: number) {
            const page = { page: 1, pageSize: 20, sortOrder: 'asc' } as const
            expect((yield* asActor(getUserById(id), reader)).roleIds).toEqual(total ? [roleId] : [])
            expect(
              (yield* asActor(listUsers({ ...page, roleId, sortBy: 'createdAt' }), reader))
                .pagination.total,
            ).toBe(total)
            expect(
              (yield* asActor(
                listRoleMembers({ ...page, id: roleId, sortBy: 'assignedAt' }),
                reader,
              )).pagination.total,
            ).toBe(total)
            expect(yield* count).toBe(total)
          })
          yield* check(0)
          const local = { ...grant, departmentId: deptRd }
          yield* db.use((d) =>
            d.insert(userRoles).values({
              ...local,
              source: 'dingtalk',
              sourceId: 'expired',
              expiresAt: sql`now() - interval '1 minute'`,
            }),
          )
          expect(yield* count).toBe(0)
          yield* db.use((d) =>
            d.insert(userRoles).values([
              local,
              {
                ...local,
                source: 'dingtalk',
                sourceId: 'active',
                expiresAt: sql`now() + interval '1 hour'`,
              },
            ]),
          )
          yield* check(1)
          yield* db.use((d) =>
            d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, roleId)),
          )
          expect(yield* count).toBe(0)
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('目录解析只在可见记录内判定唯一与歧义，四种聚合使用授权范围和独立统计单位', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const scoped = withScope(member, 'SELF_ONLY')
          const db = yield* DbService
          yield* db.use((d) =>
            d.update(departments).set({ name: '研发中心' }).where(eq(departments.id, deptOps)),
          )
          const lookup = (name: string) => asActor(resolveSemanticDepartmentForAi(name), scoped)
          expect(yield* lookup(' 研发中心 ')).toMatchObject({
            kind: 'resolved',
            department: { id: deptRd },
          })
          expect(yield* lookup('OPS')).toEqual(yield* lookup('不存在'))
          expect(
            yield* asActor(resolveSemanticRoleForAi({ roleCode: 'super_admin' }), scoped),
          ).toEqual({ kind: 'not_found' })
          expect(yield* asActor(resolveSemanticRoleForAi({ roleName: '普通' }), scoped)).toEqual({
            kind: 'not_found',
          })
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const ambiguity = yield* asActor(resolveSemanticDepartmentForAi('研发中心'), admin).pipe(
            Effect.provideService(AiEnvService, { ...env, aiRedactFields: ['name'] }),
          )
          expect(ambiguity).toMatchObject({
            kind: 'ambiguous',
            candidates: [{ label: '候选记录' }, { label: '候选记录' }],
          })
          expect(yield* asActor(resolveSemanticDepartmentForAi('RD'), admin)).toMatchObject({
            kind: 'resolved',
            department: { id: deptRd },
          })
          expect(
            (yield* asActor(Effect.flip(resolveSemanticDepartmentForAi(' ')), admin)).status,
          ).toBe(400)
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: userMember,
              roleId: SEED_IDS.roleDeptManager,
              departmentId: deptRd,
            }),
          )
          const reader = {
            ...scoped,
            roles: [
              {
                ...scoped.roles[0]!,
                permissions: [
                  'role:read',
                  'user:read',
                  'audit:read',
                  'department:read',
                ] as Permission[],
              },
            ],
          }
          const byRole = yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_role' }), reader)
          expect(byRole.total).toBe(1)
          expect(byRole.items).toMatchObject([{ count: 1 }, { count: 1 }])
          expect(
            (yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_status' }), reader)).total,
          ).toBe(1)
          expect(
            (yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_department' }), reader)).items,
          ).toMatchObject([{ key: deptRd, count: 1 }])
          const split = {
            ...reader,
            roles: [
              {
                ...reader.roles[0]!,
                dataScope: 'CUSTOM' as const,
                customDepartmentIds: [deptOps],
                scopeOverrides: [
                  {
                    permission: 'department:read' as const,
                    dataScope: 'CUSTOM' as const,
                    customDepartmentIds: [deptRd],
                  },
                ],
              },
            ],
          }
          expect(
            yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_department' }), split),
          ).toMatchObject({ total: 1, items: [{ key: deptRd, count: 1 }] })
          expect(
            (yield* asActor(
              queryOrgMetricsForAi({ metric: 'users_by_department' }),
              withScope(reader, 'CUSTOM', [deptRd]),
            )).items,
          ).toMatchObject([{ key: deptRd, count: 1 }])
          yield* syncClockToDatabase
          const now = yield* currentInstant
          yield* db.use((d) =>
            d.insert(auditLogs).values(
              [1, 10, 40].map((days) => ({
                actorId: userMember,
                actorName: '成员',
                departmentId: deptRd,
                action: '测试统计',
                resourceType: 'user',
                traceId: 'test',
                createdAt: now.subtract({ hours: days * 24 }),
              })),
            ),
          )
          expect(
            yield* asActor(queryOrgMetricsForAi({ metric: 'audit_by_action' }), reader),
          ).toMatchObject({
            range: '30d',
            items: expect.arrayContaining([{ key: '测试统计', label: '测试统计', count: 2 }]),
          })
          expect(
            yield* asActor(Effect.flip(queryOrgMetricsForAi({ metric: 'users_by_role' })), scoped),
          ).toMatchObject({ status: 403 })
          expect(
            yield* asActor(
              Effect.flip(queryOrgMetricsForAi({ metric: 'audit_by_action' })),
              scoped,
            ),
          ).toMatchObject({ status: 403 })
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('审批事务内复核并锁定会话，先退出则拒绝执行且保留待确认状态', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const store = yield* SessionStoreService
          const db = yield* DbService
          yield* requestActor(
            Effect.gen(function* () {
              const turn = yield* submit(env, undefined, '停用用户 ' + userMember)
              const card = yield* proposeAiWriteTool(
                turn,
                'setUserStatus',
                { id: userMember, status: 'disabled' },
                'disable',
                [],
              )
              const sessionId = (yield* CurrentRequestContext)!.sessionId!
              yield* store.revokeSessionById(sessionId, admin.id)
              const query = vi.spyOn(harness.pg, 'query')
              yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()))
              expect(yield* Effect.flip(approve(card, turn.conversation.id))).toMatchObject({
                code: 'UNAUTHORIZED',
              })
              expect(query.mock.calls.some(([q]) => /from "session" .*for share/i.test(q))).toBe(
                true,
              )
              const [row] = yield* db.use((d) =>
                d
                  .select({ status: aiToolExecutions.executionStatus })
                  .from(aiToolExecutions)
                  .where(eq(aiToolExecutions.id, card.executionId)),
              )
              expect(row?.status).toBe('pending')
              expect((yield* loadPrincipalFromDb(userMember, true))?.isDisabled).toBe(false)
            }).pipe(Effect.scoped),
            admin,
          )
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('默认模型仅返回公开元数据，审批契约要求会话与执行单 ID', () =>
    Effect.gen(function* () {
      const models = yield* listModels()
      expect(AiModelsSchema.parse(models)).toEqual(models)
      expect(Object.keys(models[0] ?? {}).sort()).toEqual([
        'contextWindowTokens',
        'id',
        'isDefault',
        'label',
        'providerName',
        'supportsReasoning',
        'supportsTools',
      ])
      for (const trigger of ['approve-tool', 'reject-tool']) {
        expect(AiChatRequestSchema.safeParse({ trigger, executionId: userMember }).success).toBe(
          false,
        )
        expect(AiChatRequestSchema.safeParse({ trigger, conversationId: userMember }).success).toBe(
          false,
        )
        expect(
          AiChatRequestSchema.safeParse({
            trigger,
            conversationId: userMember,
            executionId: userMember,
          }).success,
        ).toBe(true)
      }
    }).pipe(
      Effect.provideService(CurrentActor, member),
      Effect.provideService(
        AiService,
        createAiService({
          AI_DEFAULT_MODEL: 'stub-model',
          AI_MAX_STEPS: 5,
          aiModels: [
            {
              id: 'stub-model',
              model: 'stub-model',
              label: '测试模型',
              provider: 'stub',
              providerName: '模拟',
              supportsTools: true,
              supportsReasoning: false,
              reasoningTag: '',
              contextWindowTokens: 8192,
              maxOutputTokens: 512,
              egressPolicyId: 'test-policy',
              baseUrl: undefined,
              apiKey: undefined,
            },
          ],
        }),
      ),
    ),
  )
})
