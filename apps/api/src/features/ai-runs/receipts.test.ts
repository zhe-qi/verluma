import { randomUUID } from 'node:crypto'

import { RPCHandler } from '@orpc/server/fetch'
import { and, eq, sql } from 'drizzle-orm'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'
import { Spy } from 'effect/testing'
import { assert, beforeAll, beforeEach, expect, it } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { adminRouter as ai } from '#features/ai/router'
import { prepareAiChat, type AiChatTurn } from '#features/ai/service'
import { adminRouter as dicts } from '#features/dicts/router'
import { adminRouter as noticesRouter } from '#features/notices/router'
import { AiService } from '#infra/ai/ai.layer'
import { AiEnvService, parseAiEnv } from '#infra/ai/env'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { CurrentTx, DbService, type DbServiceShape } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { StepContextProvider } from '#shared/context-provider'
import { CreationReview } from '#shared/creation-binding'
import { appError } from '#shared/errors'
import { createModuleRegistry, ModuleRegistry } from '#shared/module-manifest'
import {
  createAccessMetaInterceptor,
  createOrpcEffectContextFromBase,
  ORPC_ERROR_STATUS_MAP,
} from '#shared/orpc'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import type { AppRouterContext } from '#shared/router-context'
import { createQuotaStubRedisLayer } from '#testing/ai-quota-scripts'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import {
  AiFormRunSchema,
  AiRunSchema,
  AiTaskPreferencePointerSchema,
  CreateDictTypeInputSchema,
  CreateNoticeInputSchema,
  type AiRun,
  type Permission,
} from '@verluma/contract'
import { aiRuns, auditLogs, dictTypes, idempotencyKeys, notices, roles } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { readLimit } from './logic.ts'
import { startChatRun, startFormRun } from './service.ts'

const { userMember, roleMember } = SEED_IDS
const sessionId = randomUUID()
const secondSession = randomUUID()
const permissions: Permission[] = [
  'ai:use',
  'dict:read',
  'dict:write',
  'notice:read',
  'notice:write',
]
const handler = new RPCHandler<AppRouterContext>(
  { ai, dicts, notices: noticesRouter },
  {
    errorStatuses: ORPC_ERROR_STATUS_MAP,
    clientInterceptors: [createAccessMetaInterceptor('rpc')],
  },
)
let db: DbServiceShape['adapterDb']
let context: AppRouterContext
let otherContext: AppRouterContext

beforeAll(async () => {
  const harness = await createPgliteTestHarness()
  const env = parseAiEnv({ NODE_ENV: 'test', AI_PROVIDER: 'stub' })
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
      Layer.succeed(ModuleRegistry, createModuleRegistry([], [])),
      AiService.layer(env),
      Layer.succeed(AiEnvService, env),
    ),
  )
  const base = await runtime.context()
  db = Context.get(base, DbService).adapterDb
  await seedDatabase(db)
  await db.update(roles).set({ permissions, dataScope: 'ALL' }).where(eq(roles.id, roleMember))
  const user = await runtime.runPromise(loadPrincipalFromDb(userMember, true))
  const session = async (id: string) => {
    await runtime.runPromise(
      Context.get(base, SessionStoreService).seedSession({
        id,
        userId: userMember,
        token: randomUUID(),
        expiresAt: Temporal.Instant.from('2099-01-01T00:00:00Z'),
      }),
    )
    return createOrpcEffectContextFromBase(base, {
      requestContext: {
        user,
        authMode: 'cookie',
        sessionId: id,
        traceId: randomUUID(),
        ipAddress: null,
        userAgent: null,
      },
    }) as AppRouterContext
  }
  context = await session(sessionId)
  otherContext = await session(secondSession)
  return async () => {
    await runtime.dispose()
    await harness.close()
  }
})

// 每例使用独立配额存储，两个登录会话共用该存储，限流与预算策略仍走原服务。
beforeEach(async () => {
  const runtime = ManagedRuntime.make(createQuotaStubRedisLayer())
  const redis = await runtime.runPromise(RedisService)
  const withQuota = (actor: AppRouterContext) => ({
    ...actor,
    'effect/context': Context.add(actor['effect/context'], RedisService, redis),
  })
  context = withQuota(context)
  otherContext = withQuota(otherContext)
  return () => runtime.dispose()
})

async function rpc(path: string, json: unknown, actor = context) {
  const request = new Request('http://localhost/' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ json }),
  })
  const { response } = await handler.handle(request, { context: actor })
  assert.isDefined(response)
  const body = z.object({ json: z.unknown() }).parse(await response.json())
  return { status: response.status, data: body.json }
}

async function call(path: string, json: unknown, actor = context) {
  const result = await rpc(path, json, actor)
  expect(result.status).toBe(200)
  return result.data
}

const view = () => ({ tabId: randomUUID(), viewVersion: 1 })
function reply(run: AiRun, receipt: unknown) {
  const { tabId, viewVersion, runId, version, callId } = run
  return { tabId, viewVersion, runId, version, callId, receipt }
}
async function step(run: AiRun, receipt: unknown, actor = context) {
  return AiRunSchema.parse(await call('ai/continueRun', reply(run, receipt), actor))
}

async function dictDraft(requireReference = false) {
  const first = AiRunSchema.parse(
    await call('ai/startRun', {
      ...view(),
      intent: '查一下字典，没有就帮我预填新增表单',
      ...(requireReference && { requireReference: true }),
    }),
  )
  const values = CreateDictTypeInputSchema.parse({
    code: 'proof-' + randomUUID(),
    name: '核对测试',
  })
  const draft = await step(first, { type: 'clarified', code: values.code, name: values.name })
  return { draft, values }
}

async function waitingDict(legacy = false) {
  const { draft, values } = await dictDraft()
  const operationId = legacy ? undefined : draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId })
  return { draft, waiting, operationId, values }
}

async function registeredDict() {
  const { waiting, operationId, values } = await waitingDict()
  const registered = await step(waiting, { type: 'submitting', operationId, values })
  expect(registered.progress?.saves).toMatchObject([
    { status: 'unknown', attemptId: waiting.callId },
  ])
  return { waiting, registered, values, input: { ...values, operationId, runId: waiting.runId } }
}

async function legacyDictDraft() {
  // 旧版没有确认标志或占号记录。先断言新协议完整，再还原升级前的持久数据。
  const { draft, values } = await dictDraft()
  expect(draft.progress?.confirmSave).toBe(true)
  const removed = await db
    .delete(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.scope, userMember + ':dict:create:reservation'),
        eq(idempotencyKeys.key, draft.callId),
      ),
    )
    .returning()
  expect(removed).toHaveLength(1)
  await db
    .update(aiRuns)
    .set({
      state: sql`${aiRuns.state} - 'confirmSave'`,
    })
    .where(eq(aiRuns.id, draft.runId))
  return { draft, values }
}

const record = z.object({ id: z.uuid(), updatedAt: z.iso.datetime() })
const expire = (runId: string) =>
  db
    .update(aiRuns)
    .set({ expiresAt: sql`now() - interval '1 second'` })
    .where(eq(aiRuns.id, runId))

it('未携带操作号时只能发现同编码记录，不能认领本人另一窗口的保存', async () => {
  const { waiting, values } = await waitingDict(true)
  const created = record.parse(await call('dicts/create', { ...values, name: '另一份草稿' }))
  const result = await step(waiting, { type: 'saved', id: created.id })
  expect(result.action).toEqual({ type: 'done', code: values.code, result: 'found' })
  expect(result.progress?.saves).toMatchObject([{ status: 'unknown' }])
  const again = await step(result, { type: 'reconcile', attemptId: waiting.callId, id: created.id })
  expect(again.progress?.saves).toMatchObject([{ status: 'unknown' }])
  expect(again.action).toEqual(result.action)
})

it.each(['cancelled', 'blocked'])('等保存时收到 %s 不得丢失迟到的原操作', async (type) => {
  const { waiting, registered, input } = await registeredDict()
  const stopped = await step(registered, { type })
  expect(stopped.progress?.saves).toMatchObject([{ status: 'unknown', attemptId: waiting.callId }])
  expect(stopped.action).toMatchObject({ result: 'unverified' })
  await call('dicts/create', input)
  const checked = await step(stopped, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified' }])
  expect(checked.action).toMatchObject({ result: 'verified' })
})

it('错误候选 ID 不锁死原操作，查到账本后仍可核对正确记录', async () => {
  const { waiting, registered, input } = await registeredDict()
  const wrong = await step(registered, { type: 'saved', id: randomUUID() })
  expect(wrong.action).toMatchObject({ result: 'unverified' })
  const { id } = record.parse(await call('dicts/create', input))
  const checked = await step(wrong, { type: 'reconcile', attemptId: waiting.callId, id })
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified' }])
})

it('资料核对的放弃确认仅属于当前目标，改口恢复原要求且不返还额度', async () => {
  const { draft } = await dictDraft(true)
  const missing = await step(draft, { type: 'inspectReference' })
  const waive = await step(missing, { type: 'waiveReference' })
  const original = await step(waive, { type: 'confirmWaiver' })
  expect(original.action.type).toBe('draft')
  const revised = await step(original, {
    type: 'changeGoal',
    code: 'record_status',
    name: '另一目标',
    prefill: false,
  })
  expect(revised.action).toMatchObject({
    type: 'reference',
    status: 'pending',
    code: 'record_status',
  })
  expect(revised.progress?.remainingReferences).toBe(missing.progress?.remainingReferences)
  expect(revised.progress?.remainingReads).toBe(original.progress?.remainingReads)
  expect((await rpc('ai/continueRun', reply(revised, { type: 'confirmWaiver' }))).status).toBe(409)
})

it('执行已过期时只可按原操作查账，禁止新动作、换会话与重提', async () => {
  const { waiting, registered, values, input } = await registeredDict()
  const pending = await step(registered, { type: 'saveUnknown' })
  await expire(waiting.runId)
  await call('dicts/create', input)
  const receipt = { type: 'reconcile', attemptId: waiting.callId }
  const change = { type: 'changeGoal', code: 'new_code', name: '另一个', prefill: true }
  expect((await rpc('ai/continueRun', reply(pending, change))).status).toBe(409)
  expect((await rpc('ai/continueRun', reply(pending, receipt), otherContext)).status).toBe(409)
  const resumed = await step(pending, { type: 'resume' })
  const checked = await step(resumed, receipt)
  expect(checked.action).toMatchObject({ result: 'verified' })
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(1)
})

it('旧执行读取与时间额度均耗尽仍可只读查账，不能借查账恢复执行额度', async () => {
  const { waiting, registered, input } = await registeredDict()
  const pending = await step(registered, { type: 'saveUnknown' })
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
  const state = z
    .looseObject({ reads: z.array(z.unknown()), usage: z.looseObject({}) })
    .parse(row?.state)
  await db
    .update(aiRuns)
    .set({
      state: {
        ...state,
        reads: Array.from({ length: readLimit }, () => state.reads[0]),
        usage: { ...state.usage, activeMs: 60000 },
      },
    })
    .where(eq(aiRuns.id, waiting.runId))
  const receipt = { type: 'reconcile', attemptId: waiting.callId }
  const unknown = await step(pending, receipt)
  expect(unknown.progress?.remainingReads).toBe(0)
  expect(unknown.progress?.saves).toMatchObject([{ status: 'unknown' }])
  await call('dicts/create', input)
  const checked = await step(unknown, receipt)
  expect(checked.progress?.remainingReads).toBe(0)
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified' }])
})

async function noticeTask(chatSource?: AiChatTurn['chatSource']) {
  const source =
    chatSource ?? (await pageTurn('请预填新增公告，标题为测试', '/system/notices')).turn.chatSource
  assert.isDefined(source)
  const fields = { title: '测试公告' + randomUUID(), content: '初始正文' }
  const run = AiFormRunSchema.parse(
    await Effect.runPromise(
      startFormRun(
        { ...view(), pathname: '/system/notices', draftRevision: 1 },
        fields,
        source,
      ).pipe(
        Effect.provideService(CurrentActor, context.requestContext.user!),
        Effect.provide(context['effect/context']),
      ),
    ),
  )
  const { runId, pathname, tabId, viewVersion, draftRevision } = run
  const pointer = {
    runId,
    pathname,
    tabId,
    viewVersion,
    draftRevision,
    operationId: run.operationId,
  }
  const values = CreateNoticeInputSchema.parse({
    ...fields,
    content: '人工修订正文',
    isPinned: true,
  })
  const finish = (receipt: unknown, actor = context) =>
    rpc('ai/finishFormRun', { ...pointer, receipt }, actor)
  return { run, values, finish }
}

it('普通公告新增不能认领为助手本次操作，即便是本人同标题同正文和正确 ID', async () => {
  const { values, finish } = await noticeTask()
  const saved = record.parse(await call('notices/create', values))
  const result = await finish({
    type: 'saved',
    ...saved,
    values: { title: values.title, content: values.content },
  })
  expect(result).toEqual({ status: 200, data: { result: 'unverified' } })
})

it('公告创建断线后原操作号只生成一份草稿和一条审计，刷新复查原操作', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.object({ operationId: z.uuid() }).parse(run).operationId
  const begin = { type: 'submitting', operationId, values }
  expect(await finish(begin)).toEqual({ status: 200, data: { result: 'submitting' } })
  expect(await finish(begin)).toEqual({ status: 200, data: { result: 'submitting' } })
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
  const input = { ...values, operationId, runId: run.runId }
  const saved = record.parse(await call('notices/create', input))
  const replay = record.parse(await call('notices/create', input))
  expect(replay).toEqual(saved)
  expect((await rpc('notices/create', { ...input, content: '另一次请求' })).status).toBe(422)
  expect((await rpc('notices/create', input, otherContext)).status).toBe(422)
  expect((await finish({ type: 'resume' }, otherContext)).status).toBe(409)
  await expire(run.runId)
  expect(await finish({ type: 'resume' })).toEqual({ status: 200, data: { result: 'verified' } })
  expect(await finish({ type: 'resume' })).toEqual({ status: 200, data: { result: 'verified' } })
  expect((await finish({ type: 'cancelled' })).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(1)
  const audits = await db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.resourceId, saved.id), eq(auditLogs.action, 'notice:create')))
  expect(audits).toHaveLength(1)
  expect(audits[0]?.actorId).toBe(userMember)
  const rows = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, operationId))
  expect(rows.some((row) => row.status === 'succeeded')).toBe(true)
  expect(JSON.stringify(rows)).not.toContain(values.content)
  expect(JSON.stringify(rows)).not.toContain(sessionId)
})

it('公告创建响应丢失重放同一手工操作只有一个业务 ID 和一条创建审计', async () => {
  const operationId = randomUUID()
  const input = { operationId, title: '丢失响应' + operationId, content: '只插入一次' }
  const first = record.parse(await call('notices/create', input))
  const replay = record.parse(await call('notices/create', input))
  expect.soft(replay).toEqual(first)
  const rows = await db.select().from(notices).where(eq(notices.title, input.title))
  expect.soft(rows).toHaveLength(1)
  expect(
    await db.$count(
      auditLogs,
      and(
        eq(auditLogs.action, 'notice:create'),
        sql`${auditLogs.afterSnapshot}->>'title' = ${input.title}`,
      ),
    ),
  ).toBe(1)
})

it('原字典操作已在提交前登记，阻断和页面刷新只核对该次人工确认的完整请求', async () => {
  const { waiting, operationId, values } = await waitingDict()
  const edited = { ...values, isPublic: true, description: '人工修订' }
  const submitting = await step(waiting, { type: 'submitting', operationId, values: edited })
  const input = { ...edited, operationId, runId: waiting.runId }
  expect(submitting.progress?.saves).toMatchObject([
    { status: 'unknown', attemptId: waiting.callId },
  ])
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  const mismatch = await rpc('dicts/create', { ...input, isPublic: false })
  expect(mismatch).toMatchObject({ status: 422, data: { code: 'IDEMPOTENCY_KEY_MISMATCH' } })
  expect((await rpc('dicts/create', input, otherContext)).status).toBe(422)
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  const interrupted = await step(submitting, { type: 'blocked' })
  expect(interrupted.progress?.saves).toHaveLength(1)
  const saved = record.parse(await call('dicts/create', input))
  expect(record.parse(await call('dicts/create', input))).toEqual(saved)
  const checked = await step(interrupted, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified' }])
  expect(
    await db.$count(
      auditLogs,
      and(eq(auditLogs.resourceId, saved.id), eq(auditLogs.action, 'dict:create')),
    ),
  ).toBe(1)
})

it('人工核对未明字典后独立留痕，不报告已保存，不再允许迟到写入', async () => {
  const { waiting, operationId, values } = await waitingDict()
  const submitting = await step(waiting, { type: 'submitting', operationId, values })
  const stopped = await step(submitting, { type: 'cancelled' })
  const pending = await step(stopped, { type: 'reconcile', attemptId: waiting.callId })
  const close = { type: 'closeUnverified', attemptId: waiting.callId, checked: true }
  const closed = await step(pending, close)
  expect(closed.progress?.saves).toMatchObject([{ status: 'closed' }])
  expect(closed.action).toMatchObject({ result: 'closed' })
  expect(await step(pending, close)).toEqual(closed)
  const late = { ...values, operationId, runId: waiting.runId }
  expect((await rpc('dicts/create', late)).status).toBe(409)
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  const audits = await db.select().from(auditLogs).where(eq(auditLogs.resourceId, waiting.runId))
  expect(audits).toMatchObject([
    {
      action: 'ai:reconcile-dict-save',
      resourceType: 'ai_run',
      actorId: userMember,
      afterSnapshot: { attemptId: waiting.callId, status: 'closed' },
    },
  ])
})

it('公告提交登记绑定受众和置顶，查无结果或关闭表单仍待核对，人工核销只记一次', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.object({ operationId: z.uuid() }).parse(run).operationId
  const input = { ...values, operationId, runId: run.runId }
  expect((await rpc('notices/create', input)).status).toBe(409)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  expect((await rpc('notices/create', { ...input, publishNow: true })).status).toBe(400)
  expect(
    (await rpc('notices/create', { ...input, targetScope: 'roles', targetRoleIds: [roleMember] }))
      .status,
  ).toBe(422)
  expect((await rpc('notices/create', { ...input, isPinned: false })).status).toBe(422)
  expect(await finish({ type: 'cancelled' })).toEqual({
    status: 200,
    data: { result: 'unverified' },
  })
  expect(await finish({ type: 'resume' })).toEqual({ status: 200, data: { result: 'unverified' } })
  const close = { type: 'closeUnverified', operationId, checked: true }
  expect(await finish(close)).toEqual({ status: 200, data: { result: 'closed' } })
  expect(await finish(close)).toEqual({ status: 200, data: { result: 'closed' } })
  expect((await rpc('notices/create', input)).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.resourceId, run.runId))
  expect(logs).toMatchObject([
    {
      action: 'ai:reconcile-notice-save',
      resourceType: 'ai_run',
      actorId: userMember,
      afterSnapshot: { operationId, status: 'closed' },
    },
  ])
  expect(JSON.stringify(logs)).not.toContain(values.content)
})

it('公告与字典在写入及查账时都复核原登录、读写权限和当前授权', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.object({ operationId: z.uuid() }).parse(run).operationId
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  const dict = await waitingDict()
  const pending = await step(dict.waiting, {
    type: 'submitting',
    operationId: dict.operationId,
    values: dict.values,
  })
  const restricted = permissions.filter((action) => !['dict:read', 'notice:read'].includes(action))
  await db.update(roles).set({ permissions: restricted }).where(eq(roles.id, roleMember))
  try {
    const create = await rpc('notices/create', { ...values, operationId, runId: run.runId })
    expect(create).toMatchObject({ status: 403, data: { code: 'FORBIDDEN' } })
    const denied = await rpc('dicts/create', {
      ...dict.values,
      operationId: dict.operationId,
      runId: dict.waiting.runId,
    })
    expect(denied).toMatchObject({ status: 403, data: { code: 'FORBIDDEN' } })
    expect((await finish({ type: 'resume' })).status).toBe(403)
    expect((await rpc('ai/continueRun', reply(pending, { type: 'resume' }))).status).toBe(403)
    expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
    expect(await db.$count(dictTypes, eq(dictTypes.code, dict.values.code))).toBe(0)
  } finally {
    await db.update(roles).set({ permissions }).where(eq(roles.id, roleMember))
  }
})

function brokenAudit() {
  return {
    ...context,
    'effect/context': Context.add(context['effect/context'], AuditService, {
      record: () => appError('INTERNAL_SERVER_ERROR'),
    }),
  }
}

it('公告创建后审计失败，业务行和创建收据一起回滚，原操作仍可安全重试', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  const input = { ...values, operationId, runId: run.runId }
  expect((await rpc('notices/create', input, brokenAudit())).status).toBe(500)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
  expect(
    await db.$count(
      idempotencyKeys,
      and(
        eq(idempotencyKeys.scope, userMember + ':notice:create'),
        eq(idempotencyKeys.key, operationId),
      ),
    ),
  ).toBe(0)
  expect(await finish({ type: 'resume' })).toEqual({ status: 200, data: { result: 'unverified' } })
  expect((await rpc('notices/create', { ...input, content: '改动内容' })).status).toBe(422)
  const saved = record.parse(await call('notices/create', input))
  expect(await finish({ type: 'resume' })).toEqual({ status: 200, data: { result: 'verified' } })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('字典审计失败不会遗留编码或成功回执，人工核销失败不会提前撤销原操作', async () => {
  const { waiting, values, operationId } = await waitingDict()
  const submitting = await step(waiting, { type: 'submitting', operationId, values })
  const input = { ...values, operationId, runId: waiting.runId }
  expect((await rpc('dicts/create', input, brokenAudit())).status).toBe(500)
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  const pending = await step(submitting, { type: 'saveUnknown' })
  const checked = await step(pending, { type: 'reconcile', attemptId: waiting.callId })
  const close = reply(checked, {
    type: 'closeUnverified',
    attemptId: waiting.callId,
    checked: true,
  })
  expect((await rpc('ai/continueRun', close, brokenAudit())).status).toBe(500)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, waiting.runId))).toBe(0)
  expect((await rpc('dicts/create', { ...input, name: '其他内容' })).status).toBe(422)
  await call('dicts/create', input)
  const verified = await step(checked, { type: 'reconcile', attemptId: waiting.callId })
  expect(verified.action).toMatchObject({ result: 'verified' })
})

it('只剩一次执行读取时不再打开需回读的新目标，旧操作仍可查账', async () => {
  const { waiting } = await waitingDict()
  const pending = await step(waiting, { type: 'saveUnknown' })
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
  const state = z.looseObject({ reads: z.array(z.unknown()) }).parse(row?.state)
  await db
    .update(aiRuns)
    .set({
      state: { ...state, reads: Array.from({ length: readLimit - 1 }, () => state.reads[0]) },
    })
    .where(eq(aiRuns.id, waiting.runId))
  const change = { type: 'changeGoal', code: 'last_read', name: '另一目标', prefill: true }
  expect((await rpc('ai/continueRun', reply(pending, change))).status).toBe(409)
  const checked = await step(pending, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.remainingReads).toBe(1)
  expect(checked.progress?.saves).toMatchObject([{ status: 'unknown' }])
})

it.each(['cancelled', 'blocked'])(
  '旧版预填回执尚未送达时已经发出的保存遇到 %s 仍可核实',
  async (type) => {
    const { draft, values } = await legacyDictDraft()
    const operationId = draft.callId
    const stopped = await step(draft, { type, operationId })
    expect(stopped.progress?.saves).toMatchObject([{ attemptId: draft.callId, status: 'unknown' }])
    expect(stopped.action).toMatchObject({ result: 'unverified' })
    await call('dicts/create', { ...values, operationId })
    const verified = await step(stopped, { type: 'reconcile', attemptId: draft.callId })
    expect(verified.action).toMatchObject({ result: 'verified' })
    expect(
      (await rpc('ai/continueRun', reply(draft, { type: 'drafted', operationId }))).status,
    ).toBe(409)
  },
)

it('旧页面预填回执前已保存，取消时可从原操作收据核实，不能丢失成功', async () => {
  const { draft, values } = await legacyDictDraft()
  await call('dicts/create', { ...values, operationId: draft.callId })
  const result = await step(draft, { type: 'cancelled' })
  expect(result.action).toMatchObject({ result: 'verified' })
  expect(result.progress?.saves).toMatchObject([{ status: 'verified', attemptId: draft.callId }])
})

it.each(['cancelled', 'blocked'])(
  '新任务在预填回执前收到 %s 和操作号不能当作已发出的旧保存',
  async (type) => {
    const { draft, values } = await dictDraft()
    const operationId = draft.callId
    const result = await step(draft, { type, operationId })
    expect(result.action).toEqual({ type: 'done', result: type })
    expect(result.progress?.saves).toEqual([])
    expect((await rpc('dicts/create', { ...values, operationId })).status).toBe(409)
    expect((await rpc('dicts/create', { ...values, operationId, runId: draft.runId })).status).toBe(
      409,
    )
    expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  },
)

it('旧任务恢复原号查账，改口后新发的字典草稿须升级确认且不能冲销旧收据', async () => {
  const { draft, values } = await legacyDictDraft()
  const operationId = draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId })
  expect(waiting.progress?.confirmSave).toBeUndefined()
  const pending = await step(waiting, { type: 'saveUnknown' })
  const goal = { code: 'revised_' + randomUUID(), name: '升级目标' }
  const revised = await step(pending, { type: 'changeGoal', ...goal, prefill: true })
  expect(revised.action.type).toBe('draft')
  expect.soft(revised.progress?.confirmSave).toBe(true)
  expect
    .soft((await rpc('dicts/create', { ...goal, operationId: revised.callId })).status)
    .toBe(409)
  expect.soft(await db.$count(dictTypes, eq(dictTypes.code, goal.code))).toBe(0)
  const stopped = await step(revised, { type: 'cancelled' })
  const saved = record.parse(await call('dicts/create', { ...values, operationId }))
  const checked = await step(stopped, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.saves).toMatchObject([{ code: values.code, status: 'verified' }])
  expect(checked.action).toEqual(stopped.action)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('提交前正常放弃草稿不制造未明操作，已登记的请求不能通过放弃草稿抹去', async () => {
  const first = await waitingDict()
  const discarded = await step(first.waiting, {
    type: 'discardDraft',
    operationId: first.operationId,
  })
  expect(discarded.action).toEqual({ type: 'done', result: 'cancelled' })
  expect(discarded.progress?.saves).toEqual([])
  expect(
    (await rpc('dicts/create', { ...first.values, operationId: first.operationId })).status,
  ).toBe(409)
  const { waiting, values, operationId } = await waitingDict()
  const submitted = await step(waiting, { type: 'submitting', operationId, values })
  const discard = reply(submitted, { type: 'discardDraft', operationId })
  expect((await rpc('ai/continueRun', discard)).status).toBe(409)
  expect((await rpc('dicts/create', { ...values, operationId })).status).toBe(409)
  expect((await rpc('dicts/create', { ...values, operationId, runId: randomUUID() })).status).toBe(
    422,
  )
  const pending = await step(submitted, { type: 'saveUnknown' })
  expect(
    (
      await rpc(
        'ai/continueRun',
        reply(pending, {
          type: 'closeUnverified',
          attemptId: waiting.callId,
          checked: true,
        }),
      )
    ).status,
  ).toBe(409)
})

it('公告登记绑定完整任务，错误 ID 不封死复查，草稿后来修改或删除不会重放、重复写入', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'submitting', operationId: randomUUID(), values })).status).toBe(409)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  const input = { ...values, operationId, runId: run.runId }
  expect((await rpc('notices/create', { ...values, operationId })).status).toBe(409)
  expect((await rpc('notices/create', { ...input, runId: randomUUID() })).status).toBe(422)
  const saved = record.parse(await call('notices/create', input))
  const receipt = {
    type: 'saved',
    ...saved,
    values: { title: values.title, content: values.content },
  }
  expect(await finish({ ...receipt, id: randomUUID() })).toMatchObject({
    data: { result: 'unverified' },
  })
  expect(await finish({ type: 'resume' })).toMatchObject({ data: { result: 'verified' } })
  await db.update(notices).set({ isPinned: false }).where(eq(notices.id, saved.id))
  expect(await finish({ type: 'resume' })).toMatchObject({ data: { result: 'unverified' } })
  expect((await rpc('notices/create', input)).status).toBe(409)
  await db
    .update(notices)
    .set({ deletedAt: sql`now()` })
    .where(eq(notices.id, saved.id))
  expect(await finish({ type: 'resume' })).toMatchObject({ data: { result: 'unverified' } })
  expect((await rpc('notices/create', input)).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(1)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('收到未明结果后原操作迟到，人工终结前最终复查优先报告已核实', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  const close = { type: 'closeUnverified', checked: true, operationId }
  expect((await finish(close)).status).toBe(409)
  expect(await finish({ type: 'resume' })).toMatchObject({ data: { result: 'unverified' } })
  await call('notices/create', { ...values, operationId, runId: run.runId })
  expect(await finish(close)).toMatchObject({ data: { result: 'verified' } })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, run.runId))).toBe(0)
  const dict = await waitingDict()
  const submitted = await step(dict.waiting, {
    type: 'submitting',
    operationId: dict.operationId,
    values: dict.values,
  })
  const pending = await step(submitted, { type: 'resume', operationId: dict.operationId })
  await call('dicts/create', {
    ...dict.values,
    operationId: dict.operationId,
    runId: dict.waiting.runId,
  })
  const checked = await step(pending, {
    type: 'closeUnverified',
    attemptId: dict.waiting.callId,
    checked: true,
  })
  expect(checked.action).toMatchObject({ result: 'verified' })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, dict.waiting.runId))).toBe(0)
})

it('查账限额耗尽只暂停一分钟，不消耗或重置执行额度，恢复后按原号继续', async () => {
  const { waiting, registered, input } = await registeredDict()
  const reconcile = { type: 'reconcile', attemptId: waiting.callId }
  // 后一次必须使用前一次返回的新游标。
  let next = step(registered, { type: 'saveUnknown' })
  for (let i = 0; i < 12; i++) {
    next = next.then((cursor) => step(cursor, reconcile))
  }
  const pending = await next
  expect((await rpc('ai/continueRun', reply(pending, reconcile))).status).toBe(429)
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, pending.runId))
  const state = z
    .looseObject({
      receiptWindow: z.object({ count: z.number() }),
      reads: z.array(z.unknown()),
      saves: z.array(z.unknown()),
    })
    .parse(row?.state)
  expect(state.reads).toHaveLength(1)
  expect(state.saves).toHaveLength(1)
  expect(state.receiptWindow.count).toBe(12)
  await db
    .update(aiRuns)
    .set({
      state: { ...state, receiptWindow: { count: 12, startedAt: '2020-01-01T00:00:00Z' } },
    })
    .where(eq(aiRuns.id, pending.runId))
  await call('dicts/create', input)
  const checked = await step(pending, reconcile)
  expect(checked.progress?.remainingReads).toBe(waiting.progress?.remainingReads)
  expect(checked.action).toMatchObject({ result: 'verified' })
})

it('没有助手权限和运行服务时仍可普通新增、发布公告及按稳定操作号新增', async () => {
  const normal: Permission[] = ['dict:write', 'notice:write']
  await db.update(roles).set({ permissions: normal }).where(eq(roles.id, roleMember))
  try {
    const base = Context.omit(
      AiService,
      AiEnvService,
      AiCapabilityRegistry,
    )(context['effect/context'])
    const user = await Effect.runPromise(
      loadPrincipalFromDb(userMember, true).pipe(Effect.provide(base)),
    )
    const plain = createOrpcEffectContextFromBase(base, {
      requestContext: { ...context.requestContext, user },
    }) as AppRouterContext
    const code = 'plain-' + randomUUID()
    const title = '手工公告' + randomUUID()
    const create = { title, content: '普通新增无需配置助手' }
    const draft = record.parse(await call('notices/create', create, plain))
    const published = await call('notices/create', { ...create, publishNow: true }, plain)
    expect(published).toMatchObject({ status: 'published' })
    const keyed = { ...create, operationId: randomUUID() }
    const once = record.parse(await call('notices/create', keyed, plain))
    expect(once.id).not.toBe(draft.id)
    expect(record.parse(await call('notices/create', keyed, plain))).toEqual(once)
    expect(await db.$count(notices, eq(notices.title, title))).toBe(3)
    expect(await call('dicts/create', { name: '普通字典', code }, plain)).toMatchObject({ code })
    const dictInput = { code: 'key-' + randomUUID(), name: '带号字典', operationId: randomUUID() }
    const saved = record.parse(await call('dicts/create', dictInput, plain))
    expect(record.parse(await call('dicts/create', dictInput, plain))).toEqual(saved)
  } finally {
    await db.update(roles).set({ permissions }).where(eq(roles.id, roleMember))
  }
})

it('确认后单独撤销助手权限，新建、重放、查账和人工结束均不可越权', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  const input = { ...values, operationId, runId: run.runId }
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'unverified' })
  const dict = await waitingDict()
  const submitted = await step(dict.waiting, {
    type: 'submitting',
    operationId: dict.operationId,
    values: dict.values,
  })
  const dictInput = { ...dict.values, operationId: dict.operationId, runId: dict.waiting.runId }
  const saved = record.parse(await call('dicts/create', dictInput))
  const reduced = permissions.filter((permission) => permission !== 'ai:use')
  await db.update(roles).set({ permissions: reduced }).where(eq(roles.id, roleMember))
  try {
    expect((await rpc('notices/create', input)).status).toBe(403)
    expect((await rpc('dicts/create', dictInput)).status).toBe(403)
    expect((await finish({ type: 'closeUnverified', operationId, checked: true })).status).toBe(403)
    expect(
      (await rpc('ai/continueRun', reply(submitted, { type: 'saved', id: saved.id }))).status,
    ).toBe(403)
    expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
    expect(await db.$count(auditLogs, eq(auditLogs.resourceId, run.runId))).toBe(0)
    expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
  } finally {
    await db.update(roles).set({ permissions }).where(eq(roles.id, roleMember))
  }
})

it('公告预填和人工改稿不落任务正文，收据只保存定位、授权校验和版本摘要', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  const [before] = await db.select().from(aiRuns).where(eq(aiRuns.id, run.runId))
  expect(JSON.stringify(before)).not.toContain(run.fields.content)
  expect(JSON.stringify(before)).not.toContain(run.fields.title)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  await call('notices/create', { ...values, operationId, runId: run.runId })
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'verified' })
  const [after] = await db.select().from(aiRuns).where(eq(aiRuns.id, run.runId))
  const entries = await db
    .select()
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.key, operationId))
  expect(entries).toHaveLength(2)
  const stored = JSON.stringify([after, entries])
  expect(stored).not.toContain(values.content)
  expect(stored).not.toContain(values.title)
  expect(stored).not.toContain(sessionId)
})

it('旧保存未明时新目标耗尽执行时间，刷新无需再查新目标即可返回旧操作查账', async () => {
  const { waiting, registered, values, input } = await registeredDict()
  const first = await step(registered, { type: 'saveUnknown' })
  const next = await step(first, {
    type: 'changeGoal',
    code: 'goal-' + randomUUID(),
    name: '新目标',
    prefill: true,
  })
  expect(next.action.type).toBe('draft')
  await db
    .update(aiRuns)
    .set({
      state: sql`jsonb_set(${aiRuns.state}, '{usage,activeMs}', '60000')`,
    })
    .where(eq(aiRuns.id, next.runId))
  const restored = await step(next, { type: 'resume' })
  expect(restored.action.type).toBe('done')
  expect(restored.progress?.saves).toMatchObject([{ status: 'unknown', code: values.code }])
  expect(restored.progress?.remainingReads).toBe(next.progress?.remainingReads)
  await call('dicts/create', input)
  const checked = await step(restored, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified', code: values.code }])
  expect(checked.action).toEqual(restored.action)
})

it('同操作号并发保存公告只有一份草稿，改动内容不复用确认或创建收据', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  const input = { ...values, operationId, runId: run.runId }
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  const [first, replay, changed] = await Promise.all([
    call('notices/create', input),
    call('notices/create', input),
    rpc('notices/create', { ...input, noticeType: 'maintenance' }),
  ])
  expect(record.parse(first)).toEqual(record.parse(replay))
  expect(changed).toMatchObject({ status: 422, data: { code: 'IDEMPOTENCY_KEY_MISMATCH' } })
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(1)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, record.parse(first).id))).toBe(1)
})

// 仅用真实聊天准备阶段写入规则与来源。页面交接后的回执和业务创建走正式路由。
async function pageTurn(
  text: string,
  pathname: '/system/dicts' | '/system/notices',
  conversationId?: string,
  actor = context,
) {
  const message = { id: randomUUID(), text }
  const turn = await Effect.runPromise(
    prepareAiChat(
      {
        trigger: 'submit-message',
        message,
        conversationId,
        routeContext: { pathname },
        browserPageRead: true,
        pageProtocol: 2,
        ...(pathname === '/system/dicts'
          ? { dictView: view() }
          : { formView: { ...view(), draftRevision: 1 } }),
      },
      Context.get(actor['effect/context'], AiEnvService),
      new AbortController().signal,
    ).pipe(
      Effect.tap(({ quota }) => quota.release()),
      Effect.provideService(CurrentActor, actor.requestContext.user!),
      Effect.provide(actor['effect/context']),
    ),
  )
  return { turn, messageId: message.id, conversationId: turn.conversation.id }
}

async function chatDict(intent?: string) {
  const values = CreateDictTypeInputSchema.parse({
    code: 'trial_' + randomUUID(),
    name: '配送进度',
  })
  const { turn, conversationId } = await pageTurn(
    values.name + '（' + values.code + '），' + (intent ?? '没有就帮我预填新增表单'),
    '/system/dicts',
  )
  const draft = await Effect.runPromise(
    startChatRun(
      turn,
      { code: values.code, name: values.name, prefill: true },
      { modelCalls: 1, tokens: 44, estimated: false },
    ).pipe(
      Effect.provideService(CurrentActor, context.requestContext.user!),
      Effect.provide(context['effect/context']),
    ),
  )
  return { draft, values, conversationId, source: turn.chatSource }
}

it.each([
  '取消原操作，不要再创建公告',
  '别创建了',
  '算了，只讲方法',
  'Never mind, just explain how to create a draft.',
  '把标题换成乙',
  '新任务，请创建公告草稿',
])('公告聊天先改口「%s」，原预填不得首次登记或写入', async (text) => {
  const { turn, conversationId } = await pageTurn('请预填新增公告，标题为甲', '/system/notices')
  const { run, values, finish } = await noticeTask(turn.chatSource)
  const operationId = z.uuid().parse(run.operationId)
  await pageTurn(text, '/system/notices', conversationId)
  const before = await db.$count(auditLogs, eq(auditLogs.action, 'notice:create'))
  expect.soft(await finish({ type: 'submitting', operationId, values })).toMatchObject({
    status: 409,
    data: { code: 'CONFLICT' },
  })
  expect
    .soft((await rpc('notices/create', { ...values, operationId, runId: run.runId })).status)
    .toBe(409)
  expect.soft((await rpc('notices/create', { ...values, operationId })).status).toBe(409)
  expect.soft(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
  expect.soft(await db.$count(auditLogs, eq(auditLogs.action, 'notice:create'))).toBe(before)
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, run.runId))
  expect(row).toMatchObject({
    version: 1,
    state: { result: 'waiting', chatSource: { conversationId } },
  })
  expect(run).not.toHaveProperty('chatSource')
})

it.each(['取消原操作，不要再创建字典', '算了，只讲方法', '把编码改成 delivery_status'])(
  '字典聊天先说“%s”，旧页面不能首次登记，不能改走无任务号的兼容新增',
  async (text) => {
    const { conversationId, draft, values } = await chatDict()
    const operationId = draft.callId
    const waiting = await step(draft, { type: 'drafted', operationId })
    await pageTurn(text, '/system/dicts', conversationId)
    const before = await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))
    const begin = reply(waiting, { type: 'submitting', operationId, values })
    expect.soft(await rpc('ai/continueRun', begin)).toMatchObject({
      status: 409,
      data: { code: 'CONFLICT' },
    })
    expect
      .soft((await rpc('dicts/create', { ...values, operationId, runId: waiting.runId })).status)
      .toBe(409)
    expect.soft((await rpc('dicts/create', { ...values, operationId })).status).toBe(409)
    expect.soft(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
    expect.soft(await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))).toBe(before)
    const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
    expect(row).toMatchObject({
      version: waiting.version,
      state: { chatSource: { conversationId }, saves: [] },
    })
    expect(draft).not.toHaveProperty('chatSource')
  },
)

it('同目标仅补标点或追问说明时沿用原规则，允许人工确认原公告', async () => {
  const intent = '请预填新增公告，标题为甲'
  const { turn, conversationId } = await pageTurn(intent, '/system/notices')
  assert.isDefined(turn.chatSource)
  const { run, finish, values } = await noticeTask(turn.chatSource)
  const operationId = z.uuid().parse(run.operationId)
  const rephrased = await pageTurn(intent + '。', '/system/notices', conversationId)
  expect(rephrased.turn.chatSource).toEqual(turn.chatSource)
  const question = await pageTurn('说明这个页面的用法', '/system/notices', conversationId)
  expect(question.turn.chatSource).toEqual(turn.chatSource)
  expect((await finish({ type: 'submitting', operationId, values })).data).toEqual({
    result: 'submitting',
  })
  const draft = record.parse(
    await call('notices/create', { ...values, operationId, runId: run.runId }),
  )
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'verified' })
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(1)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, draft.id))).toBe(1)
})

it('公告先登记，后取消不抹去在途操作，迟到保存和重复查账只对应一个草稿', async () => {
  const { turn, conversationId } = await pageTurn('请预填新增公告', '/system/notices')
  const { run, values, finish } = await noticeTask(turn.chatSource)
  const operationId = z.uuid().parse(run.operationId)
  const begin = { type: 'submitting', operationId, values }
  expect((await finish(begin)).data).toEqual({ result: 'submitting' })
  await pageTurn('取消原操作，不要再创建公告', '/system/notices', conversationId)
  expect((await finish(begin)).data).toEqual({ result: 'submitting' })
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'unverified' })
  const input = { ...values, operationId, runId: run.runId }
  const saved = record.parse(await call('notices/create', input))
  expect(record.parse(await call('notices/create', input))).toEqual(saved)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'verified' })
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(1)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('字典先登记，后改口保留原游标查账和迟到的保存结果', async () => {
  const { draft, conversationId, values } = await chatDict()
  const operationId = draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId })
  const begin = { type: 'submitting', operationId, values }
  const pending = await step(waiting, begin)
  await pageTurn('改成查询字典 record_status', '/system/dicts', conversationId)
  expect(await step(waiting, begin)).toEqual(pending)
  const stopped = await step(pending, { type: 'cancelled' })
  expect(stopped.progress?.saves).toMatchObject([{ status: 'unknown' }])
  const input = { ...values, operationId, runId: draft.runId }
  const saved = record.parse(await call('dicts/create', input))
  expect(record.parse(await call('dicts/create', input))).toEqual(saved)
  const checked = await step(stopped, { type: 'reconcile', attemptId: waiting.callId })
  expect(checked.progress?.saves).toMatchObject([{ status: 'verified' }])
  expect(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(1)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('升级前已登记的公告和字典没有聊天来源字段，仍能按原确认查账', async () => {
  const { run, finish, values } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  await db
    .update(aiRuns)
    .set({
      state: sql`${aiRuns.state} - 'chatSource'`,
    })
    .where(eq(aiRuns.id, run.runId))
  const notice = record.parse(
    await call('notices/create', { ...values, operationId, runId: run.runId }),
  )
  await expire(run.runId)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'verified' })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, notice.id))).toBe(1)

  const { draft, values: dictionary } = await chatDict()
  const waiting = await step(draft, { type: 'drafted', operationId: draft.callId })
  const saved = await step(waiting, {
    type: 'submitting',
    operationId: draft.callId,
    values: dictionary,
  })
  await db
    .update(aiRuns)
    .set({
      state: sql`${aiRuns.state} - 'confirmSave' - 'chatSource'`,
    })
    .where(eq(aiRuns.id, draft.runId))
  const dict = record.parse(
    await call('dicts/create', {
      ...dictionary,
      operationId: draft.callId,
      runId: draft.runId,
    }),
  )
  await expire(draft.runId)
  const restored = await step(saved, { type: 'resume', operationId: draft.callId })
  expect(restored.action).toMatchObject({ result: 'verified' })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, dict.id))).toBe(1)
})

it('旧公告缺少可信来源不能首次登记，执行到期后仍能只读恢复并封存', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  await db
    .update(aiRuns)
    .set({
      state: sql`${aiRuns.state} - 'chatSource'`,
    })
    .where(eq(aiRuns.id, run.runId))
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.key, operationId))
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(409)
  expect((await rpc('notices/create', { ...values, operationId, runId: run.runId })).status).toBe(
    409,
  )
  await expire(run.runId)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'notSubmitted' })
  expect((await rpc('notices/create', { ...values, operationId })).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
})

it('同一原消息跨登录重认后，两个登录都不能通过漏传指针解除仅回答', async () => {
  const { messageId, conversationId } = await pageTurn('说明页面用法', '/system/notices')
  const preferences = { style: 'brief', answerOnly: true }
  const input = { messageId, conversationId, version: 0, preferences }
  const first = AiTaskPreferencePointerSchema.parse(await call('ai/setTaskPreferences', input))
  const inspect = async (actor: AppRouterContext) =>
    (await pageTurn('继续说明', '/system/notices', conversationId, actor)).turn
  expect((await inspect(context)).answerOnly).toBe(true)
  const second = AiTaskPreferencePointerSchema.parse(
    await call('ai/setTaskPreferences', input, otherContext),
  )
  expect(second.messageId).toBe(messageId)
  expect(second.version).toBeGreaterThan(first.version)
  const original = await inspect(context)
  expect.soft(original.answerOnly).toBe(true)
  expect.soft(original.taskPreferences).toEqual(first)
  expect.soft(original.definitions.map(({ name }) => name)).not.toContain('prefillPageForm')
  expect((await inspect(otherContext)).taskPreferences).toEqual(second)
  const revoke = { conversationId, ...second, preferences: null }
  expect((await rpc('ai/setTaskPreferences', revoke)).status).toBe(409)
  await call('ai/setTaskPreferences', revoke, otherContext)
  expect((await inspect(otherContext)).answerOnly).toBe(false)
  expect((await inspect(context)).answerOnly).toBe(true)
  expect((await rpc('ai/setTaskPreferences', input)).status).toBe(409)
  const rows = await db.select().from(aiRuns).where(eq(aiRuns.tabId, conversationId))
  expect(rows).toHaveLength(2)
  expect(JSON.stringify(rows)).not.toContain(sessionId)
  expect(JSON.stringify(rows)).not.toContain(secondSession)
})

it('偏好旧行仍按原消息回读，另一个登录并发重认只成功一次，续期只更新自己的版本', async () => {
  const { messageId, conversationId } = await pageTurn('请说明当前页面', '/system/notices')
  const input = {
    messageId,
    conversationId,
    version: 0,
    preferences: { style: 'brief', answerOnly: true },
  }
  const first = AiTaskPreferencePointerSchema.parse(await call('ai/setTaskPreferences', input))
  await db
    .update(aiRuns)
    .set({
      state: sql`${aiRuns.state} - 'messageId'`,
    })
    .where(eq(aiRuns.id, messageId))
  const inspect = async (actor: AppRouterContext) =>
    (await pageTurn('继续说明', '/system/notices', conversationId, actor)).turn
  expect((await inspect(context)).taskPreferences).toEqual(first)
  expect((await inspect(otherContext)).taskPreferences).toBeUndefined()
  const attempts = await Promise.all([
    rpc('ai/setTaskPreferences', input, otherContext),
    rpc('ai/setTaskPreferences', input, otherContext),
  ])
  expect(attempts.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409])
  const second = AiTaskPreferencePointerSchema.parse(
    attempts.find(({ status }) => status === 200)?.data,
  )
  expect(second).toMatchObject({ messageId, version: first.version + 1 })
  expect(second.callId).not.toBe(first.callId)
  expect(await inspect(context)).toMatchObject({ answerOnly: true, taskPreferences: first })
  expect(await inspect(otherContext)).toMatchObject({ answerOnly: true, taskPreferences: second })
  await expire(messageId)
  const renewed = AiTaskPreferencePointerSchema.parse(await call('ai/setTaskPreferences', input))
  expect(renewed).toMatchObject({ messageId, version: first.version + 1 })
  expect(renewed.callId).not.toBe(first.callId)
  expect(renewed.callId).not.toBe(second.callId)
  const revoke = (pointer: typeof first, actor: AppRouterContext) =>
    rpc('ai/setTaskPreferences', { conversationId, ...pointer, preferences: null }, actor)
  expect((await revoke(first, context)).status).toBe(409)
  expect((await revoke(second, context)).status).toBe(409)
  expect((await revoke(renewed, otherContext)).status).toBe(409)
  expect(await inspect(context)).toMatchObject({ answerOnly: true, taskPreferences: renewed })
  expect(await inspect(otherContext)).toMatchObject({ answerOnly: true, taskPreferences: second })
  const rows = await db.select().from(aiRuns).where(eq(aiRuns.tabId, conversationId))
  expect(rows).toHaveLength(2)
  expect(rows.map((row) => row.state)).toMatchObject([{ messageId }, { messageId }])
})

it('新字典在预填回执前后均不允许用普通操作号绕开登记，修改的请求也不能认领', async () => {
  const { draft, values } = await dictDraft()
  const operationId = draft.callId
  expect(draft.progress?.confirmSave).toBe(true)
  const changed = { ...values, operationId, name: '另一份不同名称', isPublic: true }
  const before = await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))
  expect.soft((await rpc('dicts/create', changed)).status).toBe(409)
  const waiting = await step(draft, { type: 'drafted', operationId })
  const unregistered = await rpc('dicts/create', changed)
  expect.soft(unregistered).toMatchObject({ status: 409, data: { code: 'CONFLICT' } })
  const id = record.safeParse(unregistered.data).data?.id ?? randomUUID()
  const reported = await step(waiting, { type: 'saved', id })
  expect.soft(reported.action).toMatchObject({ result: 'unverified' })
  expect.soft(reported.progress?.saves).toMatchObject([{ status: 'unknown' }])
  expect.soft(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  expect(await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))).toBe(before)
})

it('新协议即使存在无任务号的同号旧收据，也不能在未登记时认领', async () => {
  const { waiting, operationId, values } = await waitingDict()
  // 模拟迁移期间的旧进程，只写旧式普通创建收据。新任务的确认协议仍保留。
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.key, z.uuid().parse(operationId)))
  expect(
    (await rpc('ai/continueRun', reply(waiting, { type: 'submitting', operationId, values })))
      .status,
  ).toBe(409)
  expect(
    await db.$count(idempotencyKeys, eq(idempotencyKeys.key, z.uuid().parse(operationId))),
  ).toBe(0)
  const created = record.parse(await call('dicts/create', { ...values, operationId }))
  const reported = await step(waiting, { type: 'saved', id: created.id })
  expect(reported.action).toMatchObject({ result: 'unverified' })
  expect(reported.progress?.saves).toMatchObject([{ status: 'unknown' }])
  const again = await step(reported, {
    type: 'reconcile',
    attemptId: waiting.callId,
    id: created.id,
  })
  expect(again.progress?.saves).toMatchObject([{ status: 'unknown' }])
})

it('公告登记未送达且执行期已过，服务端核实未登记后结束跟踪，迟到请求不能创建', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'waiting' })
  await expire(run.runId)
  expect((await finish({ type: 'resume' }, otherContext)).status).toBe(409)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(409)
  const result = await finish({ type: 'resume' })
  expect(result).toEqual({ status: 200, data: { result: 'notSubmitted' } })
  expect(await finish({ type: 'resume' })).toEqual(result)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(409)
  expect((await rpc('notices/create', { ...values, operationId, runId: run.runId })).status).toBe(
    409,
  )
  expect((await rpc('notices/create', { ...values, operationId })).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, values.title))).toBe(0)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.resourceId, run.runId))
  expect(logs).toMatchObject([
    {
      action: 'ai:reconcile-notice-save',
      beforeSnapshot: { operationId, status: 'waiting' },
      afterSnapshot: { operationId, status: 'notSubmitted' },
    },
  ])
})

it('公告已登记但暂查无收据时，过期不能当成从未提交', async () => {
  const { run, values, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  expect((await finish({ type: 'submitting', operationId, values })).status).toBe(200)
  await expire(run.runId)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'unverified' })
  expect((await finish({ type: 'closeUnverified', checked: true, operationId })).data).toEqual({
    result: 'closed',
  })
})

it('公告到期封存与审计同事务，审计失败仍保留原定位供下次核实', async () => {
  const { run, finish } = await noticeTask()
  const operationId = z.uuid().parse(run.operationId)
  await expire(run.runId)
  expect((await finish({ type: 'resume' }, brokenAudit())).status).toBe(500)
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, run.runId))
  expect(row).toMatchObject({ version: 1, state: { result: 'waiting' } })
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, run.runId))).toBe(0)
  const ledger = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, operationId))
  expect(ledger).toMatchObject([{ scope: userMember + ':notice:create:reservation' }])
  const retry = await Promise.all([finish({ type: 'resume' }), finish({ type: 'resume' })])
  expect(retry.map(({ data }) => data)).toEqual([
    { result: 'notSubmitted' },
    { result: 'notSubmitted' },
  ])
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, run.runId))).toBe(1)
})

it.each(['有效', '已过期但仍在账本'] as const)(
  '过渡期公告存在%s的普通旧收据，禁止自动宣告未提交',
  async (validity) => {
    const { run, values, finish } = await noticeTask()
    const operationId = z.uuid().parse(run.operationId)
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.key, operationId))
    const prior = record.parse(await call('notices/create', { ...values, operationId }))
    if (validity === '已过期但仍在账本') {
      await db
        .update(idempotencyKeys)
        .set({
          expiresAt: sql`now() - interval '1 second'`,
        })
        .where(eq(idempotencyKeys.key, operationId))
    }
    await expire(run.runId)
    expect((await finish({ type: 'resume' })).data).toEqual({ result: 'unverified' })
    expect(await db.$count(auditLogs, eq(auditLogs.resourceId, run.runId))).toBe(0)
    expect((await finish({ type: 'closeUnverified', checked: true, operationId })).data).toEqual({
      result: 'closed',
    })
    expect(await db.$count(auditLogs, eq(auditLogs.resourceId, prior.id))).toBe(1)
  },
)

const explicitIntent = '配送进度（shipment_step），先核对编码规范，没有就填好表单'
it.each([
  '如果主管审批通过再核对编码规范',
  '按保密制度',
  '按照《保密制度》',
  '领导同意后',
  '若具备资格，再核验编码规范',
  '先核对公告草稿规范',
])('独立和聊天字典助手不接受无法验证的前提 %s', async (condition) => {
  const before = await db.$count(aiRuns)
  const intent = explicitIntent.replace('先核对编码规范', condition)
  const response = await rpc('ai/startRun', { ...view(), intent, requireReference: true })
  expect.soft(response).toMatchObject({ status: 409, data: { code: 'CONFLICT' } })
  const { turn } = await pageTurn(intent, '/system/dicts')
  expect.soft(turn.definitions.map(({ name }) => name)).not.toContain('inspectDictionary')
  expect.soft(await db.$count(aiRuns)).toBe(before)
})

it.each(['如果审批通过并符合保密制度，再预填公告', '按保密制度预填公告'])(
  '缺少业务前提时，即使强制发起公告交接也无法创建任务 %s',
  async (instruction) => {
    const before = await db.$count(aiRuns)
    const { actor, check } = reviewContext()
    const { turn } = await pageTurn(instruction + '，标题为测试，正文为请知悉', '/system/notices')
    expect.soft(turn.definitions.map(({ name }) => name)).not.toContain('prefillPageForm')
    await Array.fromAsync([true, undefined] as const, async (requireReference) => {
      const attempt = await Effect.runPromise(
        startFormRun(
          { ...view(), pathname: '/system/notices', draftRevision: 1, requireReference },
          { title: '测试', content: '请知悉' },
          turn.chatSource,
        ).pipe(
          Effect.provideService(CurrentActor, actor.requestContext.user!),
          Effect.provide(actor['effect/context']),
          Effect.result,
        ),
      )
      expect.soft(attempt._tag).toBe('Failure')
    })
    expect(Spy.calls(check)).toHaveLength(0)
    expect.soft(await db.$count(aiRuns)).toBe(before)
  },
)
it.each([
  ['不勾选', {}],
  ['勾选', { requireReference: true }],
] as const)('独立字典文字明确要求先核对时，%s也要核查且不可通过放弃回执解除', async (_, option) => {
  const intent = explicitIntent
  const first = AiRunSchema.parse(await call('ai/startRun', { ...view(), intent, ...option }))
  expect(first.action).toEqual({
    type: 'reference',
    code: 'shipment_step',
    name: '配送进度',
    status: 'pending',
  })
  expect(first.progress).toMatchObject({ referenceRequired: true, remainingReads: readLimit })
  const unavailable = await step(first, { type: 'inspectReference' })
  expect(unavailable.action).toMatchObject({ status: 'unavailable' })
  const denied = await Promise.all(
    ['waiveReference', 'confirmWaiver', 'drafted'].map((type) =>
      rpc('ai/continueRun', reply(unavailable, { type })),
    ),
  )
  expect(denied).toMatchObject(
    Array.from({ length: 3 }, () => ({
      status: 409,
      data: { code: 'CONFLICT' },
    })),
  )
  const changed = await step(unavailable, {
    type: 'changeGoal',
    code: 'other_target',
    name: '改查其他目标',
    prefill: true,
  })
  expect(changed.action).toMatchObject({ type: 'reference', status: 'pending' })
  expect(changed.progress?.referenceRequired).toBe(true)
  expect((await rpc('ai/continueRun', reply(changed, { type: 'waiveReference' }))).status).toBe(409)
})

it('客户端不能传入关闭资料核查的选项', async () => {
  expect(
    (await rpc('ai/startRun', { ...view(), intent: explicitIntent, requireReference: false }))
      .status,
  ).toBe(400)
})

it.each(['核验', '核实', '查阅', '验证', '复核'])(
  '无需“先”字也识别独立字典要求%s规则',
  async (verb) => {
    const intent = explicitIntent.replace('先核对', verb)
    const first = AiRunSchema.parse(await call('ai/startRun', { ...view(), intent }))
    expect(first.action).toMatchObject({
      type: 'reference',
      code: 'shipment_step',
      status: 'pending',
    })
    expect(first.progress?.referenceRequired).toBe(true)
  },
)

type ReferenceCheck = NonNullable<typeof StepContextProvider.Service>['check']

async function reviewedDraft(check: ReferenceCheck, fromChat = false) {
  const provider = Spy.effect(check)
  const actor = {
    ...context,
    'effect/context': Context.add(reviewContext().actor['effect/context'], StepContextProvider, {
      check: provider,
    }),
  }
  const {
    draft: first,
    values,
    conversationId,
  } = fromChat
    ? await chatDict('先核对编码规范，没有就帮我预填新增表单')
    : { ...(await dictDraft(true)), conversationId: undefined }
  const evidence = await step(first, { type: 'inspectReference' }, actor)
  expect(evidence.action).toMatchObject({ type: 'reference', status: 'evidence' })
  const draft = await step(evidence, { type: 'confirmReference' }, actor)
  expect(draft.action.type).toBe('draft')
  const operationId = draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId }, actor)
  const edited = { ...values, name: '用户手动修改的名称', isPublic: true }
  const submit = () =>
    rpc(
      'ai/continueRun',
      reply(waiting, {
        type: 'submitting',
        operationId,
        values: edited,
      }),
      actor,
    )
  const input = { ...edited, operationId, runId: first.runId }
  return { waiting, submit, input, provider, conversationId, actor }
}

const evidence = { state: 'evidence', generation: 'one', ref: '只供当轮查看的引用' } as const

it.each(['旧任务未留查询摘要', '目标声明不同'])(
  '替代引擎只有代次时，%s必须重新查阅，不能跨查询传代次',
  async (reason) => {
    const { draft } = await dictDraft(true)
    const check = Spy.effect<ReferenceCheck>(() => Effect.succeed(evidence))
    const actor = {
      ...context,
      'effect/context': Context.add(context['effect/context'], StepContextProvider, { check }),
    }
    const read = await step(draft, { type: 'inspectReference' }, actor)
    await db
      .update(aiRuns)
      .set({
        state:
          reason === '旧任务未留查询摘要'
            ? sql`${aiRuns.state} #- '{reference,checked}'`
            : sql`jsonb_set(${aiRuns.state}, '{action,name}', to_jsonb('另一目标'::text))`,
      })
      .where(eq(aiRuns.id, draft.runId))
    const next = await step(read, { type: 'confirmReference' }, actor)
    expect.soft(next.action).toMatchObject({ type: 'reference', status: 'stale' })
    expect.soft(Spy.calls(check)).toHaveLength(1)
    expect(next.progress?.operationId).toBeUndefined()
  },
)

it('资料额度不足以再做提交前复核时，不交付无法登记的字典草稿', async () => {
  const { draft } = await dictDraft(true)
  const actor = {
    ...context,
    'effect/context': Context.add(context['effect/context'], StepContextProvider, {
      check: () => Effect.succeed(evidence),
    }),
  }
  const afterReads = await Array.from({ length: 5 }).reduce<Promise<AiRun>>(
    async (previous) => step(await previous, { type: 'inspectReference' }, actor),
    Promise.resolve(draft),
  )
  expect(afterReads.progress?.remainingReferences).toBe(1)
  const final = await step(afterReads, { type: 'confirmReference' }, actor)
  expect(final.action).toEqual({ type: 'done', result: 'exhausted' })
  expect(final.progress?.remainingReferences).toBe(0)
  expect(final.progress?.operationId).toBeUndefined()
  expect(await db.$count(idempotencyKeys, eq(idempotencyKeys.key, final.callId))).toBe(0)
})

it('资料换版导致未登记，回包丢失能按前驱游标恢复，重新查阅要换新操作号', async () => {
  let generation = 'one'
  const { waiting, input, submit } = await reviewedDraft(() =>
    Effect.succeed({ ...evidence, generation }),
  )
  generation = 'two'
  const first = await submit()
  expect(first.data).toMatchObject({ action: { type: 'reference', status: 'stale' } })
  expect(await submit()).toEqual(first)
  const resumed = await step(waiting, { type: 'resume', operationId: input.operationId })
  expect(resumed.action).toMatchObject({ type: 'reference', status: 'pending' })
  expect(resumed.progress?.saves).toEqual([])
  const { actor } = reviewContext(generation)
  const reviewed = await step(resumed, { type: 'inspectReference' }, actor)
  const draft = await step(reviewed, { type: 'confirmReference' }, actor)
  expect(draft.action).toMatchObject({ type: 'draft', code: input.code, name: '核对测试' })
  expect(draft.callId).not.toBe(input.operationId)
  const operationId = draft.callId
  const next = await step(draft, { type: 'drafted', operationId })
  const { runId, operationId: oldOperationId, ...values } = input
  const registered = await step(next, { type: 'submitting', operationId, values }, actor)
  expect(registered.progress).toMatchObject({
    remainingReferences: 0,
    saves: [{ status: 'unknown' }],
  })
  expect((await rpc('dicts/create', input)).status).toBe(409)
  expect((await rpc('dicts/create', { ...values, operationId: oldOperationId })).status).toBe(409)
  const saved = record.parse(await call('dicts/create', { ...values, operationId, runId }, actor))
  const checked = await step(registered, { type: 'saved', id: saved.id })
  expect(checked.action).toMatchObject({ result: 'verified' })
  expect(await db.$count(dictTypes, eq(dictTypes.code, input.code))).toBe(1)
})

it.each(['refuted', 'conflict', 'stale', 'partial', 'unknown', 'unavailable', 'changed'] as const)(
  '字典读完原文到提交登记前变成 %s，不能首次登记或写业务数据',
  async (reason) => {
    let changed = false
    const { submit, waiting, input, provider } = await reviewedDraft(() =>
      Effect.gen(function* () {
        expect(yield* CurrentTx).toBeUndefined()
        return !changed
          ? evidence
          : reason === 'changed'
            ? { ...evidence, generation: 'two' }
            : { state: reason, generation: 'one' }
      }),
    )
    changed = true
    const before = await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))
    const result = await submit()
    expect.soft(result).toMatchObject({
      status: 200,
      data: {
        action: { type: 'reference', status: reason === 'changed' ? 'stale' : reason },
        progress: { saves: [], remainingReferences: 3 },
      },
    })
    expect
      .soft(Spy.runs(provider).map(({ exit }) => exit?._tag))
      .toEqual(['Success', 'Success', 'Success'])
    expect.soft((await rpc('dicts/create', input)).status).toBe(409)
    expect.soft((await rpc('dicts/create', { ...input, runId: undefined })).status).toBe(409)
    expect.soft(await db.$count(dictTypes, eq(dictTypes.code, input.code))).toBe(0)
    expect.soft(await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))).toBe(before)
    const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
    expect(JSON.stringify([row, result])).not.toContain(evidence.ref)
    expect(JSON.stringify(row)).not.toContain(input.name)
  },
)

it('字典重新核验沿用原查询与代次，事务外读取，登记重放与查账不再请求资料', async () => {
  const calls: Parameters<ReferenceCheck>[0][] = []
  const { input, waiting, submit, provider, actor } = await reviewedDraft((request) =>
    Effect.gen(function* () {
      expect(yield* CurrentTx).toBeUndefined()
      calls.push(request)
      // 替代引擎直到登记前才发出可在事务内验证的凭据。
      return calls.length === 3 ? { ...evidence, proof: 'opaque' } : evidence
    }),
  )
  const first = await submit()
  const registered = AiRunSchema.parse(first.data)
  expect(await submit()).toEqual(first)
  expect(registered.progress?.saves).toMatchObject([
    { status: 'unknown', attemptId: waiting.callId },
  ])
  expect(calls).toHaveLength(3)
  expect(calls[2]).toMatchObject({
    query: calls[0]?.query,
    readings: [input.code, '核对测试', '字典类型', '编码'],
    previousGeneration: 'one',
  })
  expect(calls[2]?.query).not.toContain(input.name)
  expect(calls[2]?.budgetMs).toBeLessThanOrEqual(5000)
  const saved = record.parse(await call('dicts/create', input, actor))
  const result = await step(registered, { type: 'saved', id: saved.id })
  expect(result.action).toMatchObject({ result: 'verified' })
  expect(Spy.runs(provider)).toHaveLength(3)
  expect(await db.$count(auditLogs, eq(auditLogs.resourceId, saved.id))).toBe(1)
})

it('资料重验时撤销业务写权限，即使代次相同也不能登记', async () => {
  let revoke = false
  const { waiting, submit, input } = await reviewedDraft(() =>
    Effect.gen(function* () {
      expect(yield* CurrentTx).toBeUndefined()
      if (revoke) {
        yield* Effect.promise(() =>
          db
            .update(roles)
            .set({
              permissions: permissions.filter((permission) => permission !== 'dict:write'),
            })
            .where(eq(roles.id, roleMember)),
        )
      }
      return evidence
    }),
  )
  revoke = true
  try {
    expect(await submit()).toMatchObject({ status: 403, data: { code: 'FORBIDDEN' } })
  } finally {
    await db.update(roles).set({ permissions }).where(eq(roles.id, roleMember))
  }
  const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
  expect(row).toMatchObject({ version: waiting.version, state: { saves: [] } })
  expect((await rpc('dicts/create', input)).status).toBe(409)
  expect(await db.$count(dictTypes, eq(dictTypes.code, input.code))).toBe(0)
})

it.each(['页面停止', '聊天取消'] as const)(
  '字典登记前检索期间%s，迟到资料不能继续登记',
  async (mode) => {
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let hold = false
    const { waiting, input, submit, provider, conversationId } = await reviewedDraft(
      () =>
        Effect.gen(function* () {
          expect(yield* CurrentTx).toBeUndefined()
          if (hold) {
            entered.resolve()
            yield* Effect.promise(() => gate.promise)
          }
          return evidence
        }),
      mode === '聊天取消',
    )
    hold = true
    const registering = submit()
    try {
      expect(
        await Promise.race([
          entered.promise.then(() => '检索'),
          registering.then(() => '提前返回'),
        ]),
      ).toBe('检索')
      expect((await submit()).status).toBe(409)
      if (mode === '聊天取消') {
        assert.isDefined(conversationId)
        await pageTurn('取消原操作，不要再创建字典', '/system/dicts', conversationId)
      } else {
        await step(waiting, { type: 'discardDraft', operationId: input.operationId })
      }
    } finally {
      gate.resolve()
    }
    expect((await registering).status).toBe(409)
    const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, waiting.runId))
    expect(row?.state).toMatchObject({
      action: mode === '聊天取消' ? { type: 'awaitSave' } : { type: 'done', result: 'cancelled' },
      saves: [],
    })
    expect(Spy.runs(provider).map(({ exit }) => exit?._tag)).toEqual([
      'Success',
      'Success',
      'Success',
    ])
    expect((await rpc('dicts/create', input)).status).toBe(409)
    expect(await db.$count(dictTypes, eq(dictTypes.code, input.code))).toBe(0)
  },
)

function reviewContext(currentGeneration = 'one') {
  let current = true
  const check = Spy.effect<ReferenceCheck>(() =>
    Effect.gen(function* () {
      expect(yield* CurrentTx).toBeUndefined()
      return { ...evidence, generation: currentGeneration, proof: 'opaque' }
    }),
  )
  const validations: boolean[] = []
  const actor = {
    ...context,
    'effect/context': Context.add(
      Context.add(context['effect/context'], StepContextProvider, { check }),
      CreationReview,
      {
        validate: ({ generation, proof, lock }) =>
          Effect.gen(function* () {
            expect(Boolean(yield* CurrentTx)).toBe(lock)
            validations.push(lock)
            return current && proof === 'opaque' && generation === currentGeneration
          }),
      },
    ),
  }
  return {
    actor,
    check,
    validations,
    invalidate: () => {
      current = false
    },
  }
}

it('字典凭据可复用时只检索一次，提交登记后换版必须在实际写入边界拒绝', async () => {
  const { actor, check, validations, invalidate } = reviewContext()
  const { draft: pending, values } = await dictDraft(true)
  const read = await step(pending, { type: 'inspectReference' }, actor)
  const draft = await step(read, { type: 'confirmReference' }, actor)
  const operationId = draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId }, actor)
  const registered = await step(waiting, { type: 'submitting', operationId, values }, actor)
  expect(registered.progress?.saves).toMatchObject([{ status: 'unknown' }])
  invalidate()
  const input = { ...values, operationId, runId: draft.runId }
  const before = await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))
  expect.soft((await rpc('dicts/create', input, actor)).status).toBe(409)
  expect.soft((await rpc('dicts/create', input)).status).toBe(409)
  expect.soft(await db.$count(dictTypes, eq(dictTypes.code, values.code))).toBe(0)
  expect.soft(await db.$count(auditLogs, eq(auditLogs.action, 'dict:create'))).toBe(before)
  expect.soft(Spy.runs(check)).toHaveLength(1)
  expect.soft(validations).toEqual([false, false, true])
  expect(JSON.stringify(await step(registered, { type: 'resume' }))).not.toContain(evidence.ref)
})

it('字典编码是任务目标，修改目标重新查阅，手改显示名称只绑定最终确认', async () => {
  const { actor, check, validations } = reviewContext()
  const { draft: pending, values } = await dictDraft(true)
  const first = await step(pending, { type: 'inspectReference' }, actor)
  const code = 'revised_' + randomUUID()
  const changed = await step(
    first,
    { type: 'changeGoal', code, name: '新目标', prefill: true },
    actor,
  )
  expect(changed.action).toMatchObject({ type: 'reference', status: 'pending' })
  expect(
    (await rpc('ai/continueRun', reply(changed, { type: 'confirmReference' }), actor)).status,
  ).toBe(409)
  const read = await step(changed, { type: 'inspectReference' }, actor)
  const draft = await step(read, { type: 'confirmReference' }, actor)
  const operationId = draft.callId
  const waiting = await step(draft, { type: 'drafted', operationId }, actor)
  expect(
    (
      await rpc(
        'ai/continueRun',
        reply(waiting, { type: 'submitting', operationId, values }),
        actor,
      )
    ).status,
  ).toBe(409)
  const edited = { ...values, code, name: '仅手改显示名称' }
  const registered = await step(waiting, { type: 'submitting', operationId, values: edited }, actor)
  const input = { ...edited, operationId, runId: draft.runId }
  expect((await rpc('dicts/create', { ...input, name: '新目标' }, actor)).status).toBe(422)
  await call('dicts/create', input, actor)
  expect((await step(registered, { type: 'resume' })).action).toMatchObject({ result: 'verified' })
  expect(
    await db.select({ name: dictTypes.name }).from(dictTypes).where(eq(dictTypes.code, code)),
  ).toEqual([{ name: edited.name }])
  const calls = Spy.calls(check).map(({ args }) => args[0])
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ readings: [code, '新目标', '字典类型', '编码'] })
  expect(calls[1]?.previousGeneration).toBeUndefined()
  expect(JSON.stringify(calls)).not.toContain(edited.name)
  expect(validations).toEqual([false, false, true])
})

async function noticeReview(actor: AppRouterContext, required = true) {
  const { turn } = await pageTurn(
    '先核对公告草稿规范，再预填新增公告，标题为测试',
    '/system/notices',
  )
  const fields = { title: '公告资料核对' + randomUUID(), content: '公告仅交给页面核对' }
  const page = {
    ...view(),
    pathname: '/system/notices',
    draftRevision: 1,
    ...(required && { requireReference: true as const }),
  }
  const run = AiFormRunSchema.parse(
    await Effect.runPromise(
      startFormRun(page, fields, turn.chatSource, { budgetMs: 1500 }).pipe(
        Effect.provideService(CurrentActor, actor.requestContext.user!),
        Effect.provide(actor['effect/context']),
      ),
    ),
  )
  const { tabId, viewVersion, runId, draftRevision, pathname } = run
  const operationId = z.uuid().parse(run.operationId)
  const values = CreateNoticeInputSchema.parse(fields)
  const pointer = { tabId, viewVersion, runId, draftRevision, pathname, operationId }
  const finish = (receipt: unknown) => rpc('ai/finishFormRun', { ...pointer, receipt }, actor)
  const begin = { type: 'submitting', operationId, values }
  return { run, begin, finish, input: { ...values, operationId, runId } }
}

it('公告任务资料条件不可由调用方跳过，缺少资料服务时不交付预填', async () => {
  const before = await db.$count(aiRuns)
  await expect(noticeReview(context, false)).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(noticeReview(context)).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(await db.$count(aiRuns)).toBe(before)
})

it('公告只按服务端主题取证，人工核对后写入一次，资料换版不影响旧回执查账', async () => {
  const { actor, check, validations, invalidate } = reviewContext()
  const { run, finish, begin, input } = await noticeReview(actor)
  expect(run.transientReferences).toEqual([evidence.ref])
  expect(Spy.runs(check)).toHaveLength(1)
  expect(Spy.calls(check)[0]?.args[0]).toMatchObject({ readings: ['公告', '草稿'], budgetMs: 1500 })
  expect(JSON.stringify(Spy.calls(check)[0]?.args)).not.toContain(input.content)
  expect((await finish(begin)).status).toBe(409)
  const ack = { ...begin, confirmedReference: true }
  expect((await finish(ack)).data).toEqual({ result: 'submitting' })
  expect((await finish(ack)).data).toEqual({ result: 'submitting' })
  const saved = record.parse(await call('notices/create', input, actor))
  invalidate()
  expect(record.parse(await call('notices/create', input, actor))).toEqual(saved)
  const offline = {
    ...actor,
    'effect/context': Context.add(actor['effect/context'], CreationReview, {
      validate: () => Effect.succeed(false),
      withTransaction: () => Effect.fail(appError('INTERNAL_SERVER_ERROR')),
    }),
  }
  expect(record.parse(await call('notices/create', input, offline))).toEqual(saved)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'verified' })
  expect(validations).toEqual([true, true])
  const rows = await db.select().from(aiRuns).where(eq(aiRuns.id, run.runId))
  const audit = await db.select().from(auditLogs).where(eq(auditLogs.resourceId, saved.id))
  const receipts = await db
    .select()
    .from(idempotencyKeys)
    .where(eq(idempotencyKeys.key, input.operationId))
  expect(audit).toHaveLength(1)
  expect(JSON.stringify([rows, receipts, audit])).not.toContain(evidence.ref)
  expect(JSON.stringify([rows, receipts])).not.toContain(input.content)
})

it.each(['资料换版', '核对条件变化'])(
  '公告%s，登记被阻断，登记回包丢失与恢复都不能重新提交',
  async (reason) => {
    const { actor, invalidate } = reviewContext()
    const { finish, begin, input } = await noticeReview(actor)
    if (reason === '资料换版') {
      invalidate()
    } else {
      // 模拟更新后的服务端声明与预填时的核对条件不再匹配。
      await db
        .update(aiRuns)
        .set({
          state: sql`jsonb_set(${aiRuns.state}, '{checked,binding}', to_jsonb(repeat('0',64)))`,
        })
        .where(eq(aiRuns.id, input.runId))
    }
    const confirmed = { ...begin, confirmedReference: true }
    const blocked = { status: 200, data: { result: 'blocked' } }
    expect.soft(await finish(confirmed)).toEqual(blocked)
    expect.soft(await finish(confirmed)).toEqual(blocked)
    expect.soft(await finish({ type: 'resume' })).toEqual(blocked)
    expect.soft((await rpc('notices/create', input, actor)).status).toBe(409)
    expect.soft(await db.$count(notices, eq(notices.title, input.title))).toBe(0)
  },
)

it('公告登记后停用资料，真实写入和无上下文的降级请求都要停止', async () => {
  const { actor, invalidate } = reviewContext()
  const { finish, begin, input } = await noticeReview(actor)
  expect((await finish({ ...begin, confirmedReference: true })).status).toBe(200)
  invalidate()
  expect((await rpc('notices/create', input, actor)).status).toBe(409)
  expect((await rpc('notices/create', input)).status).toBe(409)
  expect(await db.$count(notices, eq(notices.title, input.title))).toBe(0)
  expect((await finish({ type: 'resume' })).data).toEqual({ result: 'unverified' })
})
