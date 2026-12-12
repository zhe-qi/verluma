// oxlint-disable vitest/no-standalone-expect -- @effect/vitest 的断言位于 it.effect 的 Effect 生成器中。
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { afterAll, beforeAll, expect, vi } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { queryOrgMetricsForAi } from '#features/dashboard/ai.service'
import { resolveSemanticRoleForAi } from '#features/roles/ai'
import { AiEnvService, parseAiEnv, type AiEnv } from '#infra/ai-env'
import { AI_QUOTA_SCRIPTS } from '#infra/ai-quota'
import { AiService, createAiService } from '#infra/ai.layer'
import { AuditService, CurrentAuditLogCollector } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService } from '#infra/db.layer'
import { EnvService, parseEnv, type AppEnv } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { RedisService, type RedisServiceShape } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { WebhookService } from '#infra/webhook.layer'
import {
  AiCapabilityRegistry,
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
  type AiWriteToolCapability,
} from '#shared/ai-capabilities'
import { resolveSemanticDepartmentForAi } from '#shared/ai-department'
import { updatePreview } from '#shared/ai-write-proposal'
import { currentInstant } from '#shared/current-instant'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { setUserDepartment } from '#shared/scope-strategy'
import { resolveWorkspacePath } from '#shared/workspace-path'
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
  params,
  notices,
  exportJobs,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { AI_SNAPSHOT_PROJECTION_VERSION, HIDDEN_HISTORY, buildModelContextWindow } from './logic.ts'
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
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [{ id: roleMember, code: 'member', permissions: ['ai:use', 'user:read'] }],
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

const createQuotaStubRedisLayer = () =>
  Layer.effect(
    RedisService,
    Effect.gen(function* () {
      const base = yield* RedisService.pipe(Effect.provide(redisLayerStub()))
      const strings = new Map<string, string>()
      const hashes = new Map<string, Map<string, string>>()
      const sets = new Map<string, Set<string>>()
      const zsets = new Map<string, Map<string, number>>()
      const prune = (inflightKey: string, now: number) => {
        const map = hashes.get(inflightKey)
        if (!map) {
          return 0
        }
        let sum = 0
        for (const [field, val] of map.entries()) {
          const match = /^(\d+):(\d+)$/.exec(val)
          if (!match || Number(match[2]) <= now) {
            map.delete(field)
          } else {
            sum += Number(match[1])
          }
        }
        return sum
      }
      const client = {
        eval: async (script: string, _numKeys: number, ...args: Array<string | number>) => {
          if (script === AI_QUOTA_SCRIPTS.ACQUIRE_STREAM) {
            const [
              activeKey,
              rateKey,
              quotaKey,
              inflightKey,
              rawNow,
              rawTtl,
              rawBudget,
              reqId,
              pre,
            ] = args as [string, string, string, string, number, number, number, string, number]
            const now = Number(rawNow)
            const ttl = Number(rawTtl)
            const budget = Number(rawBudget)
            const used = Number(strings.get(quotaKey) ?? '0')
            if (budget > 0 && used + prune(inflightKey, now) + (Number(pre) || 0) > budget) {
              return 86_400
            }
            const active = zsets.get(activeKey) ?? new Map<string, number>()
            for (const [id, score] of active.entries()) {
              if (score <= now) {
                active.delete(id)
              }
            }
            if (active.size >= 2) {
              return 1
            }
            const rate = zsets.get(rateKey) ?? new Map<string, number>()
            active.set(String(reqId), now + ttl)
            zsets.set(activeKey, active)
            rate.set(String(reqId), now)
            zsets.set(rateKey, rate)
            if (budget > 0 && Number(pre) > 0) {
              const map = hashes.get(inflightKey) ?? new Map<string, string>()
              map.set(`${reqId}:precheck`, `${Number(pre)}:${now + ttl}`)
              hashes.set(inflightKey, map)
            }
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.RESERVE_STEP) {
            const [
              quotaKey,
              inflightKey,
              settledKey,
              rawNow,
              rawTtl,
              rawBudget,
              reqId,
              stepId,
              res,
            ] = args as [string, string, string, number, number, number, string, string, number]
            const now = Number(rawNow)
            const budget = Number(rawBudget)
            if (sets.get(settledKey)?.has(String(stepId))) {
              return 0
            }
            const map = hashes.get(inflightKey) ?? new Map<string, string>()
            map.delete(`${reqId}:precheck`)
            hashes.set(inflightKey, map)
            if (budget > 0) {
              const used = Number(strings.get(quotaKey) ?? '0')
              if (used + prune(inflightKey, now) + (Number(res) || 0) > budget) {
                return 86_400
              }
              if (Number(res) > 0) {
                map.set(String(stepId), `${Number(res)}:${now + Number(rawTtl)}`)
              }
            }
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.SETTLE_STEP) {
            const [quotaKey, inflightKey, settledKey, stepId, actual, reqId] = args as [
              string,
              string,
              string,
              string,
              number,
              string,
            ]
            const settled = sets.get(settledKey) ?? new Set<string>()
            if (settled.has(String(stepId))) {
              return 0
            }
            hashes.get(inflightKey)?.delete(String(stepId))
            hashes.get(inflightKey)?.delete(`${reqId}:precheck`)
            if (Number(actual) > 0) {
              strings.set(quotaKey, String(Number(strings.get(quotaKey) ?? '0') + Number(actual)))
            }
            settled.add(String(stepId))
            sets.set(settledKey, settled)
            return 0
          }
          if (script === AI_QUOTA_SCRIPTS.RELEASE_STREAM) {
            const [activeKey, inflightKey, reqId] = args as [string, string, string]
            zsets.get(activeKey)?.delete(String(reqId))
            const map = hashes.get(inflightKey)
            if (map) {
              for (const field of map.keys()) {
                if (field.startsWith(`${reqId}:`)) {
                  map.delete(field)
                }
              }
            }
            return 0
          }
          return 0
        },
      }
      return { ...base, rawClient: client as never } satisfies RedisServiceShape
    }),
  )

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

const submit = (env: AiEnv, conversationId?: string) =>
  prepareAiChat(
    {
      trigger: 'submit-message',
      message: { id: randomUUID(), text: '核对数据' },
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

describe('AI 会话基础切片', () => {
  let harness: PgliteTestHarness
  let coreEnv: AppEnv
  let env: AiEnv
  const services = (
    capabilities: readonly AiCapabilityContribution[] = createFeatureAiCapabilities(),
  ) => {
    const hatchetLayer = hatchetLayerStub()
    const quotaRedisLayer = createQuotaStubRedisLayer()
    return Layer.mergeAll(
      harness.dbLayer,
      authzLayer,
      quotaRedisLayer,
      SessionStoreService.layer.pipe(Layer.provide(quotaRedisLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      hatchetLayer,
      storageLayerStub(),
      WebhookService.layer().pipe(Layer.provide(Layer.mergeAll(harness.dbLayer, hatchetLayer))),
      AiService.layer(env),
      AiCapabilityRegistry.layer(capabilities),
      Layer.succeed(ModuleRegistry, moduleRegistry),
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
          execute: Effect.fnUntraced(function* ({ label }) {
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
              message: { id: randomUUID(), text: '读取部件并更新名称' },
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
            'navigateToPage',
            'queryCustomWidget',
            'readPageContext',
            'updateCustomWidget',
          ])
          for (const name of ['navigateToPage', 'readPageContext']) {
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
          const decision = yield* approve(card, turn.conversation.id)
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
            toolName: '隐藏工具名',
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
            dataScope: 'DEPT_ONLY',
            roles: [
              { id: roleMember, code: 'member', permissions: ['ai:audit:read'] as Permission[] },
            ],
          } as const
          const auditor = {
            ...auditorNoBiz,
            roles: [
              {
                id: roleMember,
                code: 'member',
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

          // 欠权（缺少来源 user:read）或范围收窄（DEPT_ONLY 看 ALL 快照）的审计员必须隐藏派生消息正文、推理与 searchText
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

          const allAuditor = { ...auditor, dataScope: 'ALL' } as const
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
          const deptReaderAuditor = { ...auditor, dataScope: 'DEPT_ONLY' } as const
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
          const turn = yield* submit(env, first.conversation.id)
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
            { ...member, dataScope: 'DEPT_ONLY' as const },
            { ...member, departmentId: deptOps },
            { ...member, roles: [] },
          ]) {
            expect((yield* asActor(listMessages({ id, limit: 1 }), actor)).items[0]).toMatchObject({
              content: HIDDEN_HISTORY,
              toolCards: [HIDDEN_HISTORY],
            })
          }
          const scoped = { ...member, dataScope: 'CUSTOM', visibleDepartmentIds: [deptRd] } as const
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
              const turn = yield* submit(env)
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
              const propose = (name: string, args: unknown) =>
                proposeAiWriteTool(turn, name, args, randomUUID(), [])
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
          const turn = yield* requestActor(submit(env), actor)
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
          const second = yield* requestActor(submit(env, turn.conversation.id), actor)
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

  it.effect('公告和导出在审批事务内复核会话锚点，调岗后两张卡返回冲突', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          yield* syncClockToDatabase
          const db = yield* DbService
          const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
          const turn = yield* requestActor(submit(env), admin)
          const cards = [
            yield* requestActor(
              proposeAiWriteTool(
                turn,
                'createNoticeDraft',
                { title: '待确认公告', content: '内容' },
                'notice',
                [],
              ),
              admin,
            ),
            yield* requestActor(
              proposeAiWriteTool(turn, 'createExportJob', { jobType: 'users' }, 'export', []),
              admin,
            ),
          ]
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
          const turn = yield* requestActor(submit(env), admin)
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
            roles: [
              { id: roleMember, code: 'member', permissions: ['ai:audit:read'] as Permission[] },
            ],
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
            roles: [{ id: roleMember, code: 'member', permissions }],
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
          const narrowed = yield* asActor(listing, { ...reader, dataScope: 'DEPT_ONLY' as const })
          expect(narrowed.items.find((item) => 'id' in item && item.id === row.id)).toMatchObject({
            visibility: 'visible',
            argsJson: null,
            resultSummary: null,
          })
        }),
      )
      .pipe(Effect.provide(services())),
  )

  it.effect('目录解析只在可见记录内判定唯一与歧义，四种聚合使用授权范围和独立统计单位', () =>
    harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const scoped = { ...member, dataScope: 'SELF_ONLY' } as const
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
          expect(
            yield* asActor(resolveSemanticRoleForAi({ roleName: '普通' }), scoped),
          ).toMatchObject({ kind: 'resolved', role: { id: roleMember } })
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
            d.insert(userRoles).values({ userId: userMember, roleId: SEED_IDS.roleDeptManager }),
          )
          const reader = {
            ...scoped,
            roles: [
              {
                ...member.roles[0]!,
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
          ).toEqual([])
          expect(
            (yield* asActor(queryOrgMetricsForAi({ metric: 'users_by_department' }), {
              ...reader,
              dataScope: 'DEPT_ONLY',
            })).items,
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

  it.effect('decideAiTool 在 PG 事务外检查 Redis 活跃会话（不持行锁做 Redis IO）', () => {
    const txStates: boolean[] = []
    const baseLayer = services()
    const instrumentedSessionStore = Layer.effect(
      SessionStoreService,
      Effect.gen(function* () {
        const base = yield* SessionStoreService
        return SessionStoreService.of({
          ...base,
          hasActiveSession: (sessionId, userId) =>
            Effect.gen(function* () {
              // CurrentTx 是带默认值的 Context.Reference，未开启事务时读出 undefined
              const currentTx = yield* CurrentTx
              txStates.push(currentTx !== undefined)
              return yield* base.hasActiveSession(sessionId, userId)
            }),
        })
      }),
    ).pipe(Layer.provide(baseLayer))

    return Effect.gen(function* () {
      const db = yield* DbService
      const turn = yield* requestActor(submit(env), member)
      txStates.length = 0
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const exit = yield* requestActor(
            Effect.exit(
              decideAiTool({
                trigger: 'reject-tool',
                conversationId: turn.conversation.id,
                executionId: randomUUID(),
              }),
            ),
            member,
          )
          expect(exit._tag).toBe('Failure')
          expect(txStates.length).toBeGreaterThan(0)
          expect(txStates.every((inTx) => inTx === false)).toBe(true)
        }),
        db
          .use((d) => d.delete(aiConversations).where(eq(aiConversations.id, turn.conversation.id)))
          .pipe(Effect.ignore),
      )
    }).pipe(Effect.provide(Layer.mergeAll(baseLayer, instrumentedSessionStore)))
  })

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
