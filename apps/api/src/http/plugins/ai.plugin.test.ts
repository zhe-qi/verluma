// oxlint-disable eslint/no-await-in-loop -- 测试按顺序推进审批、共享会话配额与连接断开，避免与数据库断言竞争。
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { parseEnv as parseDotEnv } from 'node:util'

import { context as otelContext, trace } from '@opentelemetry/api'
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { simulateReadableStream } from 'ai'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { Cause, Clock, Context, Effect, Exit, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import {
  AI_SYSTEM_PROMPT,
  AI_TEXT_PROMPT,
  HIDDEN_HISTORY,
  buildModelContextWindow,
  estimateAiTokens,
  makeAiUserContext,
} from '#features/ai/logic'
import { createTasks as createAiTasks } from '#features/ai/tasks'
import { AiService, createAiService, type AiServiceShape } from '#infra/ai/ai.layer'
import { AiEnvService, parseAiEnv } from '#infra/ai/env'
import { AI_QUOTA_SCRIPTS, acquireAiStream } from '#infra/ai/quota'
import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService, parseEnv } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { buildOtelLayer } from '#infra/otel.layer'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { WebhookService } from '#infra/webhook.layer'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { SseHubService } from '#shared/sse-hub'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { setTestDepartmentAsync } from '#testing/ai-department-fixture'
import { createQuotaStubRedisLayer } from '#testing/ai-quota-scripts'
import { createHttpTestRouters } from '#testing/http-routers'
import { moduleAvailable } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { authLayerStub, hatchetLayerStub, storageLayerStub } from '#testing/stubs/index'
import { insertTestUsersAsync } from '#testing/user-membership'
import {
  WorkbenchReceiptSchema,
  WorkbenchViewSchema,
  AiFormRunSchema,
  AiRunSchema,
  isPermission,
  AiUserSelectionSchema,
  DisableSelectionHandoffSchema,
  type AiRun,
  type ContinueAiRunInput,
  AiToolExecutionOutputSchema,
  AiClarificationPointerSchema,
  type AiPageReadResponseSchema,
  type AiPageReadResult,
  AiPageReadRequestSchema,
  type AiChatRequestSchema,
  type Permission,
} from '@verluma/contract'
import {
  workbenchVersions,
  aiConversations,
  aiMessages,
  aiRuns,
  dictTypes,
  aiToolExecutionAuditLogs,
  aiToolExecutions,
  auditLogs,
  departments,
  dictItems,
  exportJobs,
  idempotencyKeys,
  notices,
  params,
  proposals,
  roleDepartments,
  userRoles,
  userDepartments,
  roles,
  users,
} from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'
import {
  formatDevWideEvent,
  formatProdWideEventJson,
  HealthRegistry,
  RuntimeServicesLive,
  ShutdownController,
  WideEventSink,
  type WideEventPayload,
} from '@verluma/runtime'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { createHttpApp } from '../app.ts'

const { userMember, userSuperAdmin, deptRd, deptOps, roleMember } = SEED_IDS
const nonVisibleUser = '哨兵-仅全局可读姓名'
const personalName = '哨兵-本人名字'
const personalEmail = 'ai-email-sentinel@example.test'

const sessionFrame = z.object({
  type: z.literal('data-session'),
  data: z.object({ conversationId: z.uuid(), title: z.string(), status: z.literal('active') }),
})
const aiRequest = (text: string, conversationId?: string, modelId?: string) => ({
  trigger: 'submit-message' as const,
  conversationId,
  modelId,
  message: { id: randomUUID(), text },
})

function frames(body: string) {
  return body.split('\n').flatMap((line) => {
    if (!line.startsWith('data: ') || line.endsWith('[DONE]')) {
      return []
    }
    return [JSON.parse(line.slice(6)) as Record<string, unknown>]
  })
}

function liveCard(output: unknown) {
  const parsed = AiToolExecutionOutputSchema.parse(output)
  if (parsed.kind !== 'card') {
    throw new Error('预期收到工具卡片')
  }
  return parsed.card
}

type StubOptions = NonNullable<Parameters<typeof createAiService>[1]>
type ProviderChunk =
  Awaited<ReturnType<NonNullable<StubOptions['doStream']>>>['stream'] extends ReadableStream<
    infer Chunk
  >
    ? Chunk
    : never

function providerStream(chunks: ProviderChunk[]) {
  return Promise.resolve({
    stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
  })
}

function stepUsage(input: number | undefined, output: number | undefined) {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  }
}

function textStep(text: string, usage: ReturnType<typeof stepUsage>) {
  return providerStream([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 'answer' },
    { type: 'text-delta', id: 'answer', delta: text },
    { type: 'text-end', id: 'answer' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
  ])
}

function toolStep(id: string, name: string, args: object | string, usage = stepUsage(10, 2)) {
  return providerStream([
    { type: 'stream-start', warnings: [] },
    {
      type: 'tool-call',
      toolCallId: id,
      toolName: name,
      input: typeof args === 'string' ? args : JSON.stringify(args),
    },
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage,
    },
  ])
}

const models = [
  { id: 'fast', supportsTools: true, egressPolicyId: 'local', contextWindowTokens: 32_768 },
  {
    id: 'reasoning',
    supportsTools: true,
    supportsReasoning: true,
    egressPolicyId: 'local',
    contextWindowTokens: 32_768,
  },
  { id: 'small', supportsTools: false, egressPolicyId: 'local', contextWindowTokens: 1600 },
  { id: 'slow', supportsTools: false, egressPolicyId: 'local', contextWindowTokens: 32_768 },
  { id: 'tiny', supportsTools: false, egressPolicyId: 'local', contextWindowTokens: 512 },
  { id: 'other', supportsTools: true, egressPolicyId: 'remote', contextWindowTokens: 32_768 },
].map((model) => ({
  ...model,
  model: model.id,
  label: model.id,
  provider: 'stub',
  providerName: '模拟',
  maxOutputTokens: 256,
}))

// 全量页用标量计数，受限页用窗口计数。两个分支都要覆盖故障注入和回放计数。
const userPageSql = /count\(\*\).*from "user".*order by.*limit/is

describe('AI 流式 HTTP 与管理端可见性', () => {
  let harness: PgliteTestHarness | undefined
  let dbRuntime: ManagedRuntime.ManagedRuntime<DbService, unknown>
  let disposeRuntime: (() => Promise<void>) | undefined
  let defaults: Record<string, string | undefined>
  const dbUrl = process.env.VERLUMA_AI_TEST_DATABASE_URL
  const events: WideEventPayload[] = []

  beforeAll(async () => {
    defaults = parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8'))
    harness = dbUrl ? undefined : await createPgliteTestHarness()
    dbRuntime = ManagedRuntime.make(harness?.dbLayer ?? DbService.layerPostgres(dbUrl!))
    disposeRuntime = () => dbRuntime.dispose()
    const db = await dbRuntime.runPromise(DbService)
    await seedDatabase(db.adapterDb)
  })

  afterAll(async () => {
    await disposeRuntime?.()
    await harness?.close()
  })

  async function setScope(
    dataScope: 'ALL' | 'DEPT_ONLY' | 'SELF_ONLY',
    userRead = true,
    aiUse = true,
    permissions: Permission[] = [],
  ) {
    const db = await dbRuntime.runPromise(DbService)
    // AI 与角色目录入口独立授权，部门范围的用户读权必须绑定实际任职。
    const local = dataScope === 'DEPT_ONLY'
    const manager = SEED_IDS.roleDeptManager
    await db.adapterDb.transaction(async (tx) => {
      await tx
        .delete(userRoles)
        .where(and(eq(userRoles.userId, userMember), eq(userRoles.roleId, manager)))
      await tx.delete(roleDepartments).where(eq(roleDepartments.roleId, roleMember))
      if (local && userRead) {
        await tx
          .update(roles)
          .set({ dataScope, permissions: ['user:read'] })
          .where(eq(roles.id, manager))
        await tx
          .insert(userRoles)
          .values({ userId: userMember, roleId: manager, departmentId: deptRd })
      }
      await tx
        .update(roles)
        .set({
          dataScope: local ? 'ALL' : dataScope,
          permissions: [
            ...(aiUse ? (['ai:use'] as const) : []),
            ...(userRead && !local ? (['user:read'] as const) : []),
            ...permissions,
          ],
        })
        .where(eq(roles.id, roleMember))
    })
  }

  async function setMember(
    update: Partial<typeof users.$inferInsert> & { departmentId?: string | null },
  ) {
    const db = await dbRuntime.runPromise(DbService)
    const { departmentId, ...account } = update
    await db.adapterDb.transaction(async (tx) => {
      if (Object.keys(account).length) {
        await tx.update(users).set(account).where(eq(users.id, userMember))
      }
      if (departmentId !== undefined) {
        await setTestDepartmentAsync(tx, userMember, departmentId)
      }
    })
  }

  async function build(
    options: Record<string, string> = {},
    hooks: {
      reply?: StubOptions['reply']
      doStream?: StubOptions['doStream']
      beforeTool?: (name: string) => Promise<void>
      beforeStep?: (step: number) => Promise<void>
      beforeQuery?: (sql: string) => Effect.Effect<void>
    } = {},
  ) {
    const env = parseEnv(defaults)
    const aiEnv = parseAiEnv({
      ...defaults,
      AI_MODELS_JSON: JSON.stringify(models),
      AI_REDACT_FIELDS: 'name,pageSecret',
      ...options,
    })
    const visits: Array<{
      id: string
      payload: Parameters<
        NonNullable<NonNullable<Parameters<typeof createAiService>[1]>['onCall']>
      >[1]
    }> = []
    const stub = createAiService(aiEnv, {
      doStream: hooks.doStream,
      delayMs: (id) => (id === 'slow' ? 900 : undefined),
      onCall: (id, payload) => visits.push({ id, payload }),
      reply:
        hooks.reply ??
        ((_id, call) =>
          JSON.stringify(call.prompt).includes(nonVisibleUser) ? nonVisibleUser : '查询已完成'),
    })
    const ai: AiServiceShape = {
      ...stub,
      generate: (input) =>
        stub.generate({
          ...input,
          prepareStep: async (step) => {
            await hooks.beforeStep?.(step.stepNumber)
            return input.prepareStep(step)
          },
          tools: Object.fromEntries(
            Object.entries(input.tools).map(([name, tool]) => {
              const execute = tool.execute
              return [
                name,
                execute && hooks.beforeTool
                  ? {
                      ...tool,
                      execute: async (...args: Parameters<typeof execute>) => {
                        await hooks.beforeTool?.(name)
                        return execute(...args)
                      },
                    }
                  : tool,
              ]
            }),
          ),
        }),
    }
    const db = await dbRuntime.runPromise(DbService)
    const dbLayer = Layer.succeed(DbService, {
      ...db,
      use: (run) =>
        db.use((adapter) => {
          const query = run(adapter)
          const toSql: unknown = Reflect.get(query, 'toSQL')
          const inspect = hooks.beforeQuery
          return typeof toSql === 'function' && inspect
            ? inspect(
                z.object({ sql: z.string() }).parse(Reflect.apply(toSql, query, [])).sql,
              ).pipe(Effect.andThen(query))
            : query
        }),
    })
    const redisLayer = createQuotaStubRedisLayer()
    const memberSessionId = randomUUID()
    const memberOtherSessionId = randomUUID()
    const adminSessionId = randomUUID()
    const sessionExpiry = Temporal.Instant.from('2099-01-01T00:00:00Z')
    const authLayer = authLayerStub({
      sessionsByCookie: {
        'ai-member': {
          userId: userMember,
          sessionId: memberSessionId,
          name: '研发成员',
          email: null,
          expiresAt: '2099-01-01T00:00:00Z',
        },
        'ai-second-session': {
          userId: userMember,
          sessionId: memberOtherSessionId,
          name: '研发成员',
          email: null,
          expiresAt: '2099-01-01T00:00:00Z',
        },
        'ai-admin': {
          userId: userSuperAdmin,
          sessionId: adminSessionId,
          name: '超级管理员',
          email: null,
          expiresAt: '2099-01-01T00:00:00Z',
        },
      },
    })
    const hatchetLayer = hatchetLayerStub()
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        dbLayer,
        redisLayer,
        SessionStoreService.layer.pipe(Layer.provide(dbLayer)),
        AuthzService.layer.pipe(Layer.provide(redisLayer)),
        AuditService.layerLive.pipe(Layer.provide(dbLayer)),
        IdempotencyService.layer.pipe(Layer.provide(dbLayer)),
        hatchetLayer,
        storageLayerStub(),
        WebhookService.layer().pipe(Layer.provide(Layer.mergeAll(dbLayer, hatchetLayer))),
        authLayer,
        Layer.succeed(AiService, ai),
        AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
        Layer.succeed(EnvService, env),
        Layer.succeed(AiEnvService, aiEnv),
        Layer.succeed(ModuleRegistry, moduleRegistry),
        RuntimeServicesLive,
        SseHubService.layer({ subscribeBroadcast: false }),
      ),
    )
    const context = await runtime.context()
    const sessionStore = Context.get(context, SessionStoreService)
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* sessionStore.seedSession({
          id: memberSessionId,
          userId: userMember,
          token: `tok-${memberSessionId}`,
          expiresAt: sessionExpiry,
        })
        yield* sessionStore.seedSession({
          id: memberOtherSessionId,
          userId: userMember,
          token: `tok-${memberOtherSessionId}`,
          expiresAt: sessionExpiry,
        })
        yield* sessionStore.seedSession({
          id: adminSessionId,
          userId: userSuperAdmin,
          token: `tok-${adminSessionId}`,
          expiresAt: sessionExpiry,
        })
      }),
    )
    const sseHub = Context.get(context, SseHubService)
    const shutdown = Context.get(context, ShutdownController)
    const app = await createHttpApp({
      env,
      shutdown,
      health: Context.get(context, HealthRegistry),
      auth: Context.get(context, AuthService),
      wideEventSink: WideEventSink.of({
        emit: (event) =>
          Effect.sync(() => {
            events.push(event)
          }),
      }),
      effectRuntime: runtime,
      routers: createHttpTestRouters(),
    })
    const headers = { origin: env.ADMIN_ORIGIN, cookie: 'better-auth.session_token=ai-member' }
    return {
      app,
      env,
      headers,
      visits,
      runtime,
      shutdown,
      sseHub,
      sessionStore,
      memberSessionId,
      memberOtherSessionId,
      adminSessionId,
      chat: (
        payload: z.input<typeof AiChatRequestSchema>,
        requestHeaders: Record<string, string> = headers,
      ) => app.inject({ method: 'POST', url: '/api/ai/chat', headers: requestHeaders, payload }),
      rpc: (method: string, json: unknown, requestHeaders: Record<string, string> = headers) =>
        app.inject({
          method: 'POST',
          url: '/api/rpc/admin/ai/' + method,
          headers: requestHeaders,
          payload: { json },
        }),
      close: async () => {
        await app.close()
        await runtime.dispose()
      },
    }
  }

  async function choosePreset(api: Awaited<ReturnType<typeof build>>) {
    const dashboard = (name: string, json?: unknown) =>
      api.app.inject({
        method: 'POST',
        url: '/api/rpc/admin/dashboard/' + name,
        headers: api.headers,
        payload: { json },
      })
    const current = await dashboard('workbench')
    const { revision } = z.object({ json: WorkbenchViewSchema }).parse(current.json()).json
    const selected = await dashboard('selectWorkbench', { versionId: null, revision })
    expect(selected.statusCode).toBe(200)
  }

  it('目前有哪些组件可直接查目录，普通用户只看到个人卡片且不生成版本', async () => {
    await setScope('ALL', false, true, [])
    let step = 0
    const api = await build(
      {},
      {
        doStream: () =>
          step++ === 0
            ? toolStep('catalog', 'listWorkbenchComponents', {})
            : textStep('可查看管理操作', stepUsage(12, 3)),
      },
    )
    try {
      const response = await api.chat(aiRequest('目前有哪些组件'))
      const tools = api.visits[0]?.payload.tools?.map((t) => t.name)
      expect(tools).toContain('listWorkbenchComponents')
      expect(tools).toContain('editWorkbench')
      const prompt = JSON.stringify(api.visits[1]?.payload.prompt)
      expect(prompt).toContain('登录终端分布')
      expect(prompt).not.toMatch(/asyncHealthRate|activeUsers|Radar/)
      expect(response.body).not.toContain('data-workbench-receipt')
    } finally {
      await api.close()
    }
  })

  it('工作台按一轮合并编辑，普通问题不触发偏好写入，撤权后回放和审计隐藏回执', async () => {
    await setScope('ALL', false, true, ['audit:read', 'ai:audit:read'])
    let step = 0
    const api = await build(
      {},
      {
        doStream: () => {
          switch (step++) {
            case 0:
              return toolStep('read-board', 'readWorkbench', {})
            case 1:
              return toolStep('remove-panel', 'editWorkbench', {
                edits: [{ op: 'remove', id: 'card6' }],
                more: true,
              })
            case 2:
              return toolStep('wide-trend', 'editWorkbench', {
                edits: [{ op: 'resize', id: 'card5', width: 'full' }],
              })
            default:
              return textStep('仅查询', stepUsage(12, 3))
          }
        },
      },
    )
    try {
      await choosePreset(api)
      const response = await api.chat(aiRequest('去掉客户端分布，把趋势图放宽，其他保持不变'))
      const stream = frames(response.body)
      const id = sessionFrame.parse(stream[0]).data.conversationId
      expect(stream.filter((part) => part.type === 'data-workbench-preview')).toHaveLength(2)
      const receipts = stream.filter((part) => part.type === 'data-workbench-receipt')
      expect(receipts).toHaveLength(1)
      const receipt = WorkbenchReceiptSchema.parse(receipts[0]?.data)
      expect(receipt.selected).toBe(true)
      expect(api.visits[0]?.payload.tools?.map((t) => t.name)).toEqual(
        expect.arrayContaining(['readWorkbench', 'editWorkbench']),
      )
      const db = await dbRuntime.runPromise(DbService)
      const saved = await db.adapterDb
        .select()
        .from(workbenchVersions)
        .where(eq(workbenchVersions.conversationId, id))
      expect(saved).toHaveLength(1)
      expect(saved[0]?.definition.elements.card5).toMatchObject({ props: { width: 'full' } })
      expect(saved[0]?.definition.elements.card6).toBeUndefined()
      const replay = () => api.rpc('listMessages', { id })
      expect((await replay()).body).toContain(receipt.versionId)
      const audit = () =>
        api.rpc('listAuditToolExecutions', { conversationId: id, page: 1, pageSize: 10 })
      expect((await audit()).body).toContain(receipt.versionId)
      await setScope('ALL', false, true, ['ai:audit:read'])
      expect((await replay()).body).not.toContain(receipt.versionId)
      expect((await audit()).body).not.toContain(receipt.versionId)
      const follow = await api.chat(aiRequest('最近七天登录成功率是多少？', id))
      expect(api.visits).toHaveLength(4)
      expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).not.toContain(receipt.versionId)
      expect(api.visits.at(-1)?.payload.tools?.map((t) => t.name)).toContain('editWorkbench')
      expect(follow.body).not.toContain('data-workbench-receipt')
      await api.rpc('removeConversation', { id })
      await db.adapterDb.delete(aiConversations).where(eq(aiConversations.id, id))
      expect(
        await db.adapterDb
          .select()
          .from(workbenchVersions)
          .where(eq(workbenchVersions.id, receipt.versionId)),
      ).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it('工作台提交前并发选用预设只留下冲突草稿，回放不显示成功', async () => {
    await setScope('ALL', false, true)
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const count = await db.$count(workbenchVersions)
    let step = 0
    const api = await build(
      {},
      {
        doStream: () =>
          step++ === 0
            ? toolStep('layout', 'readWorkbench', {})
            : toolStep('draft', 'editWorkbench', { edits: [{ op: 'range', range: '90d' }] }),
        beforeStep: async (index) => {
          if (index === 1) {
            await choosePreset(api)
          }
        },
      },
    )
    try {
      const response = await api.chat(aiRequest('把工作台改为近90天'))
      const stream = frames(response.body)
      const id = sessionFrame.parse(stream[0]).data.conversationId
      expect(stream.filter((frame) => frame.type === 'data-workbench-conflict')).toHaveLength(1)
      expect(response.body).not.toContain('data-workbench-receipt')
      expect((await api.rpc('listMessages', { id })).body).not.toContain('已保存并选用')
      expect(await db.$count(workbenchVersions)).toBe(count)
    } finally {
      await api.close()
    }
  })

  it('工作台已发预览时断开原流，迟到的模型编辑不能提交', async () => {
    await setScope('ALL', false, true)
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const count = await db.$count(workbenchVersions)
    const gate = Promise.withResolvers<void>()
    let downstream: AbortSignal | undefined
    let step = 0
    const api = await build(
      {},
      {
        doStream: async (_id, call) => {
          switch (step++) {
            case 0:
              return toolStep('layout', 'readWorkbench', {})
            case 1:
              return toolStep('draft', 'editWorkbench', {
                edits: [{ op: 'range', range: '7d' }],
                more: true,
              })
            default:
              downstream = call.abortSignal
              await gate.promise
              return toolStep('late', 'editWorkbench', { edits: [{ op: 'range', range: '90d' }] })
          }
        },
      },
    )
    const controller = new AbortController()
    try {
      const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
      const response = await fetch(address + '/api/ai/chat', {
        method: 'POST',
        headers: { ...api.headers, 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify(aiRequest('把工作台周期调整为近90天')),
        signal: controller.signal,
      })
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      let output = ''
      while (!output.includes('data-workbench-preview')) {
        const { done, value } = await reader.read()
        if (done) {
          throw new Error('流在预览前结束')
        }
        output += value
      }
      await vi.waitFor(() => expect(downstream?.aborted).toBe(false))
      controller.abort()
      await vi.waitFor(() => expect(downstream?.aborted).toBe(true))
      gate.resolve()
      await api.app.close()
      expect(await db.$count(workbenchVersions)).toBe(count)
    } finally {
      controller.abort()
      gate.resolve()
      await api.close()
    }
  })

  it('工作台校验失败和未完成草稿不生成任何个人版本', async () => {
    await setScope('ALL', false, true)
    let step = 0
    const api = await build(
      {},
      {
        doStream: () => {
          switch (step++) {
            case 0:
            case 2:
              return toolStep('read', 'readWorkbench', {})
            case 1:
              return toolStep('forbidden', 'editWorkbench', {
                edits: [{ op: 'removeHidden', id: 'hidden-0' }],
              })
            case 3:
              return toolStep('unfinished', 'editWorkbench', {
                edits: [{ op: 'range', range: '90d' }],
                more: true,
              })
            default:
              return textStep('已提交', stepUsage(12, 3))
          }
        },
      },
    )
    try {
      const db = await dbRuntime.runPromise(DbService)
      for (const text of ['移除首页不可见卡片', '把工作台改为90天']) {
        const response = await api.chat(aiRequest(text))
        const id = sessionFrame.parse(frames(response.body)[0]).data.conversationId
        expect(response.body).not.toContain('data-workbench-receipt')
        expect(response.body).not.toContain('已提交')
        expect(
          await db.adapterDb
            .select()
            .from(workbenchVersions)
            .where(eq(workbenchVersions.conversationId, id)),
        ).toEqual([])
      }
    } finally {
      await api.close()
    }
  })

  it('输入预测只使用本人最近的可见正文，跨模型复用同一外发策略，缓存命中仍复核权限', async () => {
    await setScope('ALL')
    let suggestion = '按账号状态概括上面的结果'
    const api = await build(
      { AI_PREDICTION_MODEL: 'fast' },
      {
        reply: (id) => (id === 'fast' ? suggestion : '用户查询完成'),
      },
    )
    try {
      const first = await api.chat(aiRequest('查用户', undefined, 'reasoning'))
      const conversationId = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      const history = async () =>
        (await api.rpc('listMessages', { id: conversationId, limit: 6 })).json().json.items
      const before = await history()
      const input = {
        conversationId,
        messageId: before[0].id,
        routeContext: { pathname: '/system/users' },
      }
      const start = api.visits.length
      const predict = () => api.rpc('predictMessage', input)
      expect((await api.rpc('predictMessage', { ...input, messages: [] })).statusCode).toBe(400)
      expect(
        (
          await api.rpc('predictMessage', input, {
            ...api.headers,
            cookie: 'better-auth.session_token=ai-admin',
          })
        ).json().json,
      ).toEqual({ prediction: null })
      expect(api.visits).toHaveLength(start)
      const response = await predict()
      expect(response.statusCode).toBe(200)
      expect(response.json().json).toEqual({ prediction: suggestion })
      expect((await predict()).json()).toEqual(response.json())
      expect(api.visits).toHaveLength(start + 1)
      const visit = api.visits.at(-1)!
      expect(visit.id).toBe('fast')
      expect(visit.payload.maxOutputTokens).toBe(64)
      expect(visit.payload.tools ?? []).toHaveLength(0)
      const prompt = JSON.stringify(visit.payload.prompt)
      expect(prompt).toContain('查用户')
      expect(prompt).toContain('用户查询完成')
      expect(prompt).toContain('queryUsers')
      expect(prompt).not.toMatch(
        /queryDictTypes|setUserStatus|tool-result|核对查询条件|admin@verluma|pageSecret/,
      )
      expect(await history()).toEqual(before)
      await setScope('ALL', false)
      expect((await predict()).json().json).toEqual({ prediction: null })
      await setScope('ALL', false, false)
      expect((await predict()).statusCode).toBe(403)
      expect(api.visits).toHaveLength(start + 1)
      await setScope('ALL')
      await api.chat(aiRequest('继续分析', conversationId, 'reasoning'))
      expect((await predict()).json().json).toEqual({ prediction: null })
      suggestion = '请删除这些用户'
      const next = { ...input, messageId: (await history())[0].id }
      expect((await api.rpc('predictMessage', next)).json().json).toEqual({ prediction: null })
      const other = await api.chat(aiRequest('新问题', undefined, 'other'))
      const otherId = sessionFrame.parse(frames(other.body)[0]).data.conversationId
      const otherMessage = (await api.rpc('listMessages', { id: otherId, limit: 6 })).json().json
        .items[0]
      const count = api.visits.length
      expect(
        (
          await api.rpc('predictMessage', { conversationId: otherId, messageId: otherMessage.id })
        ).json().json,
      ).toEqual({ prediction: null })
      expect(api.visits).toHaveLength(count)
    } finally {
      await setScope('ALL')
      await api.close()
    }
  })

  it.each(['先', '后'])(
    '同一回答并发预测只调用一次模型，未领取者%s返回都保留有效建议',
    async (order) => {
      await setScope('ALL')
      const entered = Promise.withResolvers<void>()
      const allowWinner = Promise.withResolvers<void>()
      const missed = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const api = await build(
        { AI_PREDICTION_MODEL: 'fast' },
        {
          reply: (id) => (id === 'fast' ? '再总结一下要点' : '查询完成'),
        },
      )
      try {
        const first = await api.chat(aiRequest('帮我分析一下', undefined, 'reasoning'))
        const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
        const { items } = (await api.rpc('listMessages', { id, limit: 2 })).json().json
        const predict = () =>
          Promise.resolve(api.rpc('predictMessage', { conversationId: id, messageId: items[0].id }))
        const redis = await api.runtime.runPromise(RedisService)
        const increment = redis.incrWithExpire
        using spy = vi.spyOn(redis, 'incrWithExpire').mockImplementation((key, ttl) =>
          increment(key, ttl).pipe(
            Effect.tap((count) =>
              Effect.promise(async () => {
                if (count === 1) {
                  entered.resolve()
                  await allowWinner.promise
                } else {
                  missed.resolve()
                  await release.promise
                }
              }),
            ),
          ),
        )
        const winner = predict()
        await entered.promise
        const loser = predict()
        await missed.promise
        if (order === '先') {
          release.resolve()
          await loser
        }
        allowWinner.resolve()
        expect((await winner).json().json).toEqual({ prediction: '再总结一下要点' })
        release.resolve()
        expect((await loser).json().json).toEqual({ prediction: null })
        expect((await predict()).json().json).toEqual({ prediction: '再总结一下要点' })
        expect(spy).toHaveBeenCalledTimes(2)
        expect(api.visits).toHaveLength(2)
      } finally {
        allowWinner.resolve()
        release.resolve()
        await api.close()
      }
    },
  )

  it('输入预测返回前会话已删除时丢弃迟到建议', async () => {
    await setScope('ALL')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let predicting = false
    const api = await build(
      { AI_PREDICTION_MODEL: 'fast' },
      {
        reply: (id) => (id === 'fast' ? '再总结一下要点' : '查询完成'),
        beforeStep: async () => {
          if (predicting) {
            entered.resolve()
            await release.promise
          }
        },
      },
    )
    try {
      const first = await api.chat(aiRequest('帮我分析一下', undefined, 'reasoning'))
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      const { items } = (await api.rpc('listMessages', { id, limit: 2 })).json().json
      predicting = true
      const pending = Promise.resolve(
        api.rpc('predictMessage', { conversationId: id, messageId: items[0].id }),
      )
      await entered.promise
      expect((await api.rpc('removeConversation', { id })).statusCode).toBe(200)
      release.resolve()
      expect((await pending).json().json).toEqual({ prediction: null })
      expect(api.visits).toHaveLength(2)
    } finally {
      release.resolve()
      await api.close()
    }
  })

  it('输入预测过滤无权查询，超时取消模型调用并结算，重复请求不再出站', async () => {
    await setScope('ALL', false)
    const api = await build(
      { AI_PREDICTION_MODEL: 'fast' },
      {
        reply: (id) => (id === 'fast' ? '查询所有用户' : '数据概况'),
      },
    )
    const cancelled = Promise.withResolvers<void>()
    const slow = await build(
      { AI_PREDICTION_MODEL: 'slow', AI_STREAM_TIMEOUT_MS: '500' },
      {
        doStream: async (_, { abortSignal }) => {
          abortSignal?.addEventListener('abort', () => cancelled.resolve(), { once: true })
          await cancelled.promise
          return providerStream([])
        },
      },
    )
    try {
      const first = await api.chat(aiRequest('帮我概括一下', undefined, 'reasoning'))
      const conversationId = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      const { items } = (await api.rpc('listMessages', { id: conversationId, limit: 2 })).json()
        .json
      const input = {
        conversationId,
        messageId: items[0].id,
        routeContext: { pathname: '/system/users' },
      }
      expect((await api.rpc('predictMessage', input)).json().json).toEqual({ prediction: null })
      const prompt = JSON.stringify(api.visits.at(-1)?.payload.prompt)
      expect(prompt).toContain('数据概况')
      expect(prompt).not.toMatch(/queryUsers|用户管理/)
      const response = await slow.rpc('predictMessage', input)
      expect(response.statusCode).toBe(200)
      expect(response.json().json).toEqual({ prediction: null })
      await cancelled.promise
      expect((await slow.rpc('predictMessage', input)).json().json).toEqual({ prediction: null })
      expect(slow.visits).toHaveLength(1)
      const redis = await slow.runtime.runPromise(RedisService)
      const now = await slow.runtime.runPromise(Clock.currentTimeMillis)
      const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
      expect(
        Number(await slow.runtime.runPromise(redis.get(`ai:quota:${userMember}:${day}`))),
      ).toBeGreaterThan(0)
    } finally {
      cancelled.resolve()
      await slow.close()
      await api.close()
      await setScope('ALL')
    }
  })

  const view = () => ({ tabId: randomUUID(), viewVersion: 1 })
  function reply(run: AiRun, receipt: ContinueAiRunInput['receipt']): ContinueAiRunInput {
    const { runId, version, callId, tabId, viewVersion } = run
    return { runId, version, callId, tabId, viewVersion, receipt }
  }

  it('独立助手和输入预测只收到单侧用量时按预留量结算', async () => {
    await setScope('ALL', false, true, ['dict:read'])
    const api = await build(
      { AI_PREDICTION_MODEL: 'fast' },
      {
        doStream: (id, call) => {
          if (id === 'fast' && call.tools?.length) {
            return toolStep(
              'lookup',
              'inspectDictionary',
              { code: null, name: null, prefill: false },
              stepUsage(10, undefined),
            )
          }
          return id === 'fast'
            ? textStep('请总结要点', stepUsage(undefined, 2))
            : textStep('数据概况', stepUsage(10, 2))
        },
      },
    )
    try {
      const redis = await api.runtime.runPromise(RedisService)
      using quota = vi.spyOn(redis.rawClient!, 'eval')
      const reservations = () =>
        quota.mock.calls
          .filter(([script]) => script === AI_QUOTA_SCRIPTS.RESERVE_STEP)
          .map((call) => Number(call.at(-1)))
      const first = await api.chat(aiRequest('帮我看看', undefined, 'reasoning'))
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      const { items } = (await api.rpc('listMessages', { id, limit: 2 })).json().json
      const guess = await api.rpc('predictMessage', { conversationId: id, messageId: items[0].id })
      expect(guess.json().json).toEqual({ prediction: '请总结要点' })
      const run = await api.rpc('startRun', { ...view(), intent: '查一个字典' })
      const { runId } = AiRunSchema.parse(run.json().json)
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, runId))
      const [, predicted, lookup] = reservations()
      expect(row?.state).toMatchObject({ usage: { estimated: true, tokens: lookup } })
      const now = await api.runtime.runPromise(Clock.currentTimeMillis)
      const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
      const used = await api.runtime.runPromise(redis.get(`ai:quota:${userMember}:${day}`))
      expect(Number(used)).toBe(12 + predicted! + lookup!)
    } finally {
      await api.close()
    }
  })

  it('跨页选中研发中心全部停用账号，拒绝同量换人、截断、条件变化与撤权', async () => {
    const permissions: Permission[] = ['user:write', 'department:read']
    await setScope('ALL', true, true, permissions)
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const ids = Array.from({ length: 81 }, () => randomUUID())
    const expected = ids.slice(0, 80)
    const other = ids[80]!
    const api = await build()
    async function request() {
      const selectionView = view()
      const result = await api.chat({
        ...aiRequest('筛选并选中研发中心全部停用账号'),
        routeContext: { pathname: '/system/users' },
        selectionView,
      })
      expect(result.statusCode).toBe(200)
      const event = frames(result.body).find(({ type }) => type === 'data-user-selection')
      expect(event).toMatchObject({
        transient: true,
        data: { ...selectionView, departmentId: deptRd, status: 'disabled' },
      })
      return AiUserSelectionSchema.parse(event?.data)
    }
    try {
      await insertTestUsersAsync(
        db,
        ids.map((id, i) => ({
          id,
          name: 'pilot-' + i,
          username: 'pilot-' + i,
          email: id + '@example.invalid',
          status: 'disabled',
          departmentId: id === other ? deptOps : deptRd,
        })),
      )
      const selection = await request()
      expect(selection.ids.toSorted()).toEqual(expected.toSorted())
      expect(JSON.stringify(api.visits)).not.toContain(expected[0])
      const verify = (input: unknown) => api.rpc('verifyUserSelection', input)
      const { expiresAt: _, ...receipt } = selection
      expect((await verify({ ...receipt, ids: expected.slice(0, 20) })).statusCode).toBe(409)
      expect((await verify({ ...receipt, ids: [...expected.slice(1), other] })).statusCode).toBe(
        409,
      )
      expect((await verify({ ...receipt, departmentId: deptOps })).statusCode).toBe(409)
      // 跨页重排后重试的是同一个集合，两个并发回执只推进一次版本。
      const results = await Promise.all([
        verify({ ...receipt, ids: expected }),
        verify({ ...receipt, ids: expected.toReversed() }),
      ])
      expect(results.map((r) => r.statusCode)).toEqual([200, 200])
      expect(results.map((r) => r.json().json)).toEqual([{ count: 80 }, { count: 80 }])
      const [stored] = await db.select().from(aiRuns).where(eq(aiRuns.id, receipt.runId))
      expect(stored).toMatchObject({ version: 2, state: { verified: true, count: 80 } })
      expect(JSON.stringify(stored)).not.toContain(expected[0])
      const next = await request()
      const { expiresAt: _expiry, ...changed } = next
      await setTestDepartmentAsync(db, expected[79]!, deptOps)
      await setTestDepartmentAsync(db, other, deptRd)
      expect((await verify({ ...receipt, ids: expected })).statusCode).toBe(409)
      expect((await verify(changed)).statusCode).toBe(409)
      expect(
        (await verify({ ...changed, ids: [...expected.slice(0, 79), other] })).statusCode,
      ).toBe(409)
      await setScope('SELF_ONLY', true, true, permissions)
      expect((await verify(changed)).statusCode).toBe(409)
      await setScope('ALL', true, true, ['department:read'])
      expect((await verify(changed)).statusCode).toBe(403)
      expect(
        await db.$count(users, and(inArray(users.id, ids), eq(users.status, 'disabled'))),
      ).toBe(81)
    } finally {
      await db.delete(users).where(inArray(users.id, ids))
      await api.close()
    }
  })

  it.skipIf(!moduleAvailable('approvals'))(
    '页面名单只允许空参数交接，交接后停止生成，原文名单和页面选择不能混用',
    async () => {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      await setScope(
        'ALL',
        true,
        true,
        ['user:write', 'ai:mutate', 'approval:read', 'approval:start'].filter(isPermission),
      )
      const name = 'previewSelectedUsersForDisable'
      let args: object = {}
      const api = await build({}, { doStream: async () => toolStep(randomUUID(), name, args) })
      const disableView = { ...view(), selectionVersion: 3 }
      const ask = (text = '把跨页勾选的账号交给另一人复核，批准后停用') =>
        api.chat({
          ...aiRequest(text),
          routeContext: { pathname: '/system/users' },
          disableView,
          browserPageRead: true,
        })
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const ids = Array.from({ length: 77 }, () => randomUUID())
      try {
        await insertTestUsersAsync(
          db,
          ids.map((id) => ({ id, username: 'pilot-' + id, name: '测试账号' })),
        )
        const response = await ask()
        const event = frames(response.body).find((f) => f.type === 'data-disable-selection')
        expect(event).toMatchObject({ transient: true, data: disableView })
        const ref = DisableSelectionHandoffSchema.parse(event?.data)
        expect(api.visits).toHaveLength(1)
        expect(api.visits[0]?.payload.tools?.map((t) => t.name)).toContain(name)
        expect(JSON.stringify(api.visits)).not.toContain(ref.runId)
        expect((await api.rpc('syncDisableSelection', { ...disableView, ids })).statusCode).toBe(
          200,
        )
        const preview = await api.rpc('previewDisableSelection', { ...ref, ids })
        expect(preview.json().json?.targets).toHaveLength(77)
        expect(
          (await api.rpc('previewDisableSelection', { ...ref, ids: ids.slice(0, 20) })).statusCode,
        ).toBe(409)
        expect(
          (
            await api.rpc('previewDisableSelection', {
              ...ref,
              ids: Array.from({ length: 101 }, () => randomUUID()),
            })
          ).statusCode,
        ).toBe(400)
        expect(JSON.stringify(api.visits)).not.toContain(ids[0])
        const mixed = await ask('停用所选账号，另加 ' + ids.slice(0, 2).join('、'))
        expect(mixed.body).not.toContain('data-disable-selection')
        args = { ids }
        expect((await ask()).body).not.toContain('data-disable-selection')
        for (const mode of ['drain', 'off']) {
          vi.stubEnv('AGENT_WRITES', mode)
          args = {}
          expect((await ask()).body).not.toContain('data-disable-selection')
          expect(api.visits.at(-1)?.payload.tools?.map((tool) => tool.name)).not.toContain(name)
        }
      } finally {
        await db.delete(users).where(inArray(users.id, ids))
        await api.close()
        vi.unstubAllEnvs()
      }
    },
  )

  it.skipIf(!moduleAvailable('approvals'))(
    'P4 聊天只接受明确的完整名单，指定的另一账号登录后才能批准',
    async () => {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      await setScope(
        'ALL',
        true,
        true,
        ['user:write', 'ai:mutate', 'approval:read', 'approval:start'].filter(isPermission),
      )
      const ids = [randomUUID(), randomUUID(), randomUUID()]
      let proposed = ids.slice(0, 2)
      let inquiryOnly = true
      const api = await build(
        {},
        {
          doStream: async () =>
            inquiryOnly
              ? textStep('请核对账号状态', stepUsage(10, 2))
              : toolStep(randomUUID(), 'proposeChange', {
                  change: { kind: 'disable', ids: proposed },
                }),
        },
      )
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const ask = async (targets: string[]) =>
        frames((await api.chat(aiRequest('批量停用 ' + targets.join('、')))).body).find(
          (f) => f.type === 'data-proposal',
        )?.data
      const rpc = (name: string, json: unknown, admin = false) =>
        api.app.inject({
          method: 'POST',
          url: '/api/rpc/admin/proposals/' + name,
          headers: admin
            ? { ...api.headers, cookie: 'better-auth.session_token=ai-admin' }
            : api.headers,
          payload: { json },
        })
      try {
        await insertTestUsersAsync(
          db,
          ids.map((id) => ({ id, username: 'pilot-' + id, name: '虚构用户' })),
        )
        const inquiry = await api.chat(aiRequest('查询以下两个账号是否停用 ' + proposed.join('、')))
        inquiryOnly = false
        expect(inquiry.body).not.toContain('data-proposal')
        expect(await db.$count(proposals, eq(proposals.actorId, userMember))).toBe(0)
        expect(await ask(ids)).toBeUndefined()
        expect(await ask(ids.slice(1))).toBeUndefined()
        proposed = ids
        const ref = await ask(ids)
        expect(ref).toEqual({ id: expect.any(String) })
        const card = (await rpc('get', ref)).json().json
        const submit = {
          id: card.id,
          digest: card.digest,
          version: card.version,
          decision: { action: 'submit', reviewerId: userSuperAdmin },
        }
        // 即使是超管，在指派前也不是该提案的参与者。
        const hidden = await rpc('get', ref, true)
        expect(hidden.statusCode).toBe(404)
        expect(hidden.body).not.toContain(ids[0]!)
        const personal = await rpc('list', {}, true)
        expect(personal.statusCode).toBe(200)
        expect(personal.body).not.toContain(card.id)
        expect((await rpc('decide', submit, true)).statusCode).toBe(404)
        expect((await rpc('get', ref)).json().json).toEqual(card)
        expect(
          await db.$count(users, and(inArray(users.id, ids), eq(users.status, 'disabled'))),
        ).toBe(0)
        const review = (await rpc('decide', submit)).json().json
        expect(review).toMatchObject({ state: 'review', reviewerId: userSuperAdmin })
        const disabled = () =>
          db.$count(users, and(inArray(users.id, ids), eq(users.status, 'disabled')))
        expect(await disabled()).toBe(0)
        const approveInput = {
          ...submit,
          version: review.version,
          decision: { action: 'approve' },
        }
        expect((await rpc('decide', approveInput)).statusCode).toBe(404)
        expect(await disabled()).toBe(0)
        const result = (await rpc('decide', approveInput, true)).json().json
        expect(result).toMatchObject({
          state: 'approved',
          decidedBy: userSuperAdmin,
          result: { ids: ids.toSorted() },
        })
        expect(await disabled()).toBe(3)
      } finally {
        vi.unstubAllEnvs()
        await db.delete(users).where(inArray(users.id, ids))
        await api.close()
      }
    },
  )

  it('公告改稿只在管理台展示原文，聊天与回执续写均不发送正文', async () => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
    await setScope('ALL', false, true, ['notice:read', 'notice:write', 'ai:mutate'])
    const id = randomUUID()
    const content = '原文标记-' + randomUUID()
    const change = { kind: 'notice', id, title: '更新后的标题' }
    const api = await build(
      {},
      {
        doStream: async (_id, call) =>
          JSON.stringify(call).includes('suggestNext')
            ? toolStep('hint', 'suggestNext', { next: 'notice' })
            : toolStep('draft', 'proposeChange', { change }),
      },
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const rpc = (name: string, json: unknown) =>
      api.app.inject({
        method: 'POST',
        url: '/api/rpc/admin/' + name,
        headers: api.headers,
        payload: { json },
      })
    try {
      await db.insert(notices).values({ id, title: '原标题', content })
      const response = await api.chat(aiRequest('把公告草稿 ' + id + ' 的标题改为更新后的标题'))
      const ref = frames(response.body).find((frame) => frame.type === 'data-proposal')?.data
      expect(ref).toEqual({ id: expect.any(String) })
      expect(response.body).not.toContain(content)
      const card = (await rpc('proposals/get', ref)).json().json
      expect(card).toMatchObject({
        state: 'pending',
        diff: {
          kind: 'notice',
          before: { title: '原标题', content },
          after: { title: change.title, content },
        },
      })
      const result = await rpc('proposals/decide', {
        id: card.id,
        digest: card.digest,
        version: card.version,
        decision: { action: 'confirm' },
      })
      expect(result.json().json).toMatchObject({
        state: 'confirmed',
        result: { kind: 'notice', id },
      })
      const hint = await rpc('ai/explainProposal', ref)
      expect(hint.json().json?.hint).toContain('重新送审')
      expect(api.visits).toHaveLength(2)
      expect(JSON.stringify(api.visits.map((visit) => visit.payload))).not.toContain(content)
      expect(JSON.stringify(api.visits[1]?.payload)).not.toContain(id)
    } finally {
      vi.unstubAllEnvs()
      await db.delete(notices).where(eq(notices.id, id))
      await api.close()
    }
  })

  it.each([true, false])(
    'P4 聊天只交接引用，跨主体不可确认，续写故障 %s 不重复业务',
    async (fail) => {
      vi.stubEnv('AGENT_WRITES', 'enabled')
      await setScope('ALL', false, true, ['dict:read', 'dict:write', 'ai:mutate'])
      const code = 'p4_' + randomUUID().slice(0, 8)
      const change = { kind: 'item', code, label: '待处理', value: 'pending' }
      const api = await build(
        {},
        {
          doStream: async (_id, call) => {
            if (JSON.stringify(call).includes('suggestNext')) {
              if (fail) {
                throw new Error('模拟提交后的模型故障')
              }
              return toolStep('hint', 'suggestNext', { next: 'item' })
            }
            return toolStep('p4', 'proposeChange', { change })
          },
        },
      )
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const rpc = (name: string, json: unknown, headers = api.headers) =>
        api.app.inject({
          method: 'POST',
          url: '/api/rpc/admin/proposals/' + name,
          headers,
          payload: { json },
        })
      try {
        const [parent] = await db.insert(dictTypes).values({ code, name: '试验' }).returning()
        const response = await api.chat(aiRequest('给 ' + code + ' 新增待处理 pending'))
        const ref = frames(response.body).find((frame) => frame.type === 'data-proposal')?.data
        expect(ref).toEqual({ id: expect.any(String) })
        expect(JSON.stringify(api.visits[0]?.payload)).not.toContain('upsertDictItem')
        expect(response.body).not.toContain('"value":"pending"')
        const card = (await rpc('get', ref)).json().json
        expect(card).toMatchObject({
          state: 'pending',
          diff: { parent: { id: parent!.id }, value: 'pending' },
        })
        const decision = {
          id: card.id,
          digest: card.digest,
          version: card.version,
          decision: { action: 'confirm' },
        }
        expect(
          (
            await rpc('decide', decision, {
              ...api.headers,
              cookie: 'better-auth.session_token=ai-admin',
            })
          ).statusCode,
        ).toBe(404)
        const items = () => db.select().from(dictItems).where(eq(dictItems.dictTypeId, parent!.id))
        expect(await items()).toHaveLength(0)
        const result = (await rpc('decide', decision)).json().json
        expect(result).toMatchObject({ state: 'confirmed', decidedBy: userMember })
        const explain = () =>
          api.app.inject({
            method: 'POST',
            url: '/api/rpc/admin/ai/explainProposal',
            headers: api.headers,
            payload: { json: ref },
          })
        const hint = await explain()
        expect(hint.statusCode).toBe(fail ? 500 : 200)
        expect(hint.json().json?.hint?.includes('字典管理页')).toBe(fail ? undefined : true)
        expect((await explain()).statusCode).toBe(409)
        expect(JSON.stringify(api.visits.at(-1)?.payload)).toContain('suggestNext')
        expect(JSON.stringify(api.visits.at(-1)?.payload)).not.toContain(code)
        expect((await rpc('decide', decision)).json().json).toEqual(result)
        expect(await items()).toEqual([
          expect.objectContaining({ id: result.result.id, value: 'pending' }),
        ])
        expect(api.visits).toHaveLength(2)
      } finally {
        vi.unstubAllEnvs()
        await api.close()
      }
    },
  )

  it('聊天只向发起请求的字典页下发临时任务，回执不再推理，历史不能重新触发动作', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    const dictView = view()
    const text = '查一下有没有订单状态，没有就帮我填好新增表单'
    try {
      const response = await api.chat({
        ...aiRequest(text),
        routeContext: { pathname: '/system/dicts' },
        dictView,
      })
      expect(response.statusCode).toBe(200)
      const events = frames(response.body)
      const { conversationId } = sessionFrame.parse(events[0]).data
      const actions = events.filter(({ type }) => type === 'data-page-run')
      expect(actions).toHaveLength(1)
      expect(actions[0]).toHaveProperty('transient', true)
      const draft = AiRunSchema.parse(actions[0]?.data)
      expect(draft).toMatchObject({
        ...dictView,
        action: { type: 'draft', name: '订单状态', code: 'order_status' },
      })
      expect(response.body).not.toContain('inspectDictionary')
      expect(JSON.stringify(api.visits)).not.toContain(dictView.tabId)
      const stopped = await api.rpc('continueRun', reply(draft, { type: 'blocked' }))
      expect(stopped.json().json.action).toEqual({ type: 'done', result: 'blocked' })
      const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, draft.runId))
      expect(row?.state).toMatchObject({ conversationId, usage: { modelCalls: 1 } })
      expect(api.visits).toHaveLength(1)
      const otherPage = await api.chat({
        ...aiRequest(text, conversationId),
        routeContext: { pathname: '/system/users' },
        dictView,
      })
      expect(otherPage.statusCode).toBe(200)
      expect(otherPage.body).not.toContain('data-page-run')
      expect(JSON.stringify(api.visits.at(-1)?.payload)).not.toContain(draft.runId)
      const unmounted = await api.chat({
        ...aiRequest(text),
        routeContext: { pathname: '/system/dicts' },
      })
      expect(unmounted.statusCode).toBe(200)
      expect(unmounted.body).not.toContain('data-page-run')
      expect(await db.$count(aiRuns)).toBe(before + 1)
    } finally {
      await api.close()
    }
  })

  it('独立助手不创建会话，澄清、并发预填回执与人工保存复查沿用同一任务预算', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const reads: string[] = []
    const api = await build(
      {},
      {
        beforeQuery: (statement) =>
          Effect.sync(() => {
            if (/select .* from "dict_types".*where .*"code" = /i.test(statement)) {
              reads.push(statement)
            }
          }),
      },
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const conversations = await db.$count(aiConversations)
    const active = view()
    const code = 'pilot-' + randomUUID()
    try {
      const first = await api.rpc('startRun', {
        ...active,
        intent: '帮我确认一下，没有就填好新增表单',
      })
      expect(first.statusCode).toBe(200)
      const clarify = AiRunSchema.parse(first.json().json)
      expect(clarify.action).toEqual({ type: 'clarify' })
      const input = reply(clarify, { type: 'clarified', code, name: '订单状态' })
      const [a, b] = await Promise.all([
        api.rpc('continueRun', input),
        api.rpc('continueRun', input),
      ])
      expect(a.statusCode).toBe(200)
      expect(b.statusCode).toBe(200)
      const draft = AiRunSchema.parse(a.json().json)
      expect(b.json().json).toEqual(draft)
      expect(draft).toMatchObject({
        ...active,
        runId: clarify.runId,
        version: 2,
        action: { type: 'draft', code, name: '订单状态' },
      })
      expect(reads).toHaveLength(1)
      expect(await db.$count(dictTypes, eq(dictTypes.code, code))).toBe(0)
      const duplicate = reply(clarify, { type: 'clarified', code: 'record_status', name: '状态' })
      expect((await api.rpc('continueRun', duplicate)).statusCode).toBe(409)
      const applied = reply(draft, { type: 'drafted' })
      const waiting = AiRunSchema.parse((await api.rpc('continueRun', applied)).json().json)
      expect(waiting.action).toEqual({ type: 'awaitSave', code })
      expect(reads).toHaveLength(1)
      expect(await db.$count(dictTypes, eq(dictTypes.code, code))).toBe(0)
      const saved = await api.app.inject({
        method: 'POST',
        url: '/api/rpc/admin/dicts/create',
        headers: api.headers,
        payload: { json: { code, name: '手动编辑后的名称' } },
      })
      expect(saved.statusCode).toBe(200)
      const id = z.uuid().parse(saved.json().json.id)
      const beforeVerify = reads.length
      const verify = reply(waiting, { type: 'saved', id })
      const confirmed = await api.rpc('continueRun', verify)
      expect(confirmed.statusCode).toBe(200)
      const done = AiRunSchema.parse(confirmed.json().json)
      expect(done).toMatchObject({
        runId: clarify.runId,
        version: 4,
        action: { type: 'done', result: 'verified', code },
      })
      expect((await api.rpc('continueRun', verify)).json().json).toEqual(done)
      expect((await api.rpc('continueRun', applied)).statusCode).toBe(409)
      expect(reads.length - beforeVerify).toBe(1)
      expect(api.visits).toHaveLength(1)
      expect(JSON.stringify(api.visits)).not.toContain(code)
      expect(await db.$count(aiConversations)).toBe(conversations)
      const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, clarify.runId))
      expect(row?.state).toMatchObject({
        usage: { modelCalls: 1, tokens: 44, estimated: false },
        reads: [
          { tool: 'findDictTypeByCode', code, recordId: null },
          { tool: 'findDictTypeByCode', code, recordId: id },
        ],
      })
      expect(JSON.stringify(row)).not.toContain('手动编辑后的名称')
    } finally {
      await api.close()
    }
  })

  const usageSchema = z.object({ usage: z.object({ activeMs: z.number() }) })
  it('独立助手刷新后只恢复澄清或重新读库，旧动作失效，等待不重置预算', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    try {
      const first = AiRunSchema.parse(
        (await api.rpc('startRun', { ...view(), intent: '没有就填好表单' })).json().json,
      )
      const resume = reply(first, { type: 'resume' })
      const [a, b] = await Promise.all([
        api.rpc('continueRun', resume),
        api.rpc('continueRun', resume),
      ])
      expect(a.statusCode).toBe(200)
      expect(b.json().json).toEqual(a.json().json)
      const current = AiRunSchema.parse(a.json().json)
      // 只改变兼职，主部门、会话和动作权限均不变，已经消费的回执也不能再次取得结果。
      await db
        .insert(userDepartments)
        .values({ userId: userMember, departmentId: deptOps, isPrimary: false })
      try {
        expect((await api.rpc('continueRun', resume)).statusCode).toBe(409)
      } finally {
        await db
          .delete(userDepartments)
          .where(
            and(eq(userDepartments.userId, userMember), eq(userDepartments.departmentId, deptOps)),
          )
      }
      expect(current).toMatchObject({
        runId: first.runId,
        version: 2,
        expiresAt: first.expiresAt,
        action: { type: 'clarify' },
      })
      const code = 'alpha-' + randomUUID()
      const answer = { type: 'clarified', code, name: '测试' } as const
      expect((await api.rpc('continueRun', reply(first, answer))).statusCode).toBe(409)
      const draft = AiRunSchema.parse(
        (await api.rpc('continueRun', reply(current, answer))).json().json,
      )
      expect(draft.action.type).toBe('draft')
      const waiting = AiRunSchema.parse(
        (await api.rpc('continueRun', reply(draft, { type: 'drafted' }))).json().json,
      )
      const [prior] = await db.select().from(aiRuns).where(eq(aiRuns.id, first.runId))
      await setScope('ALL', false, true, ['dict:read'])
      const refresh = reply(waiting, { type: 'resume' })
      expect((await api.rpc('continueRun', refresh)).statusCode).toBe(403)
      await setScope('ALL', false, true, ['dict:read', 'dict:write'])
      const [x, y] = await Promise.all([
        api.rpc('continueRun', refresh),
        api.rpc('continueRun', refresh),
      ])
      expect(x.json().json).toEqual(y.json().json)
      expect(x.json().json).toMatchObject({
        runId: first.runId,
        expiresAt: first.expiresAt,
        version: 5,
        action: { type: 'done', code, result: 'notFound' },
      })
      const [after] = await db.select().from(aiRuns).where(eq(aiRuns.id, first.runId))
      expect(after?.state).toMatchObject({
        usage: { modelCalls: 1, tokens: 44 },
        reads: [{ code }, { code }],
      })
      expect(usageSchema.parse(after?.state).usage.activeMs).toBeGreaterThanOrEqual(
        usageSchema.parse(prior?.state).usage.activeMs,
      )
      expect(api.visits).toHaveLength(1)
      expect(await db.$count(dictTypes, eq(dictTypes.code, code))).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('澄清回执的响应丢失后，旧游标只能复查，不能再次打开详情', async () => {
    await setScope('ALL', false, true, ['dict:read'])
    const api = await build()
    try {
      const first = AiRunSchema.parse(
        (await api.rpc('startRun', { ...view(), intent: '查某个字典' })).json().json,
      )
      const receipt = reply(first, { type: 'clarified', code: 'record_status', name: '状态' })
      expect((await api.rpc('continueRun', receipt)).json().json.action.type).toBe('open')
      const resume = reply(first, { type: 'resume' })
      expect((await api.rpc('continueRun', { ...resume, callId: randomUUID() })).statusCode).toBe(
        409,
      )
      const recovered = await api.rpc('continueRun', resume)
      expect(recovered.json().json).toMatchObject({
        runId: first.runId,
        version: 3,
        action: { type: 'done', code: 'record_status', result: 'found' },
      })
      expect((await api.rpc('continueRun', receipt)).statusCode).toBe(409)
      expect(api.visits).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it('用尽活跃时间后，刷新和澄清不能重新取得额度，仍可取消', async () => {
    await setScope('ALL', false, true, ['dict:read'])
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    try {
      const first = AiRunSchema.parse(
        (await api.rpc('startRun', { ...view(), intent: '查一个字典' })).json().json,
      )
      const where = eq(aiRuns.id, first.runId)
      await db
        .update(aiRuns)
        .set({
          state: sql`jsonb_set(${aiRuns.state},'{usage,activeMs}','60000')`,
        })
        .where(where)
      const exhausted = reply(first, { type: 'clarified', name: '状态', code: 'record_status' })
      expect((await api.rpc('continueRun', exhausted)).statusCode).toBe(409)
      expect((await api.rpc('continueRun', reply(first, { type: 'resume' }))).statusCode).toBe(409)
      const stopped = await api.rpc('continueRun', reply(first, { type: 'cancelled' }))
      expect(stopped.json().json.action).toEqual({ type: 'done', result: 'cancelled' })
      const [row] = await db.select().from(aiRuns).where(where)
      expect(row?.state).toMatchObject({ usage: { activeMs: 60000, modelCalls: 1 }, reads: [] })
      expect(api.visits).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it('独立助手停止请求将取消传给下游，迟到响应不生成任务', async () => {
    await setScope('ALL', false, true, ['dict:read'])
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    let providerSignal: AbortSignal | undefined
    const gate = Promise.withResolvers<void>()
    const api = await build(
      {},
      {
        doStream: async (_id, call) => {
          providerSignal = call.abortSignal
          await gate.promise
          return toolStep('late', 'inspectDictionary', {
            code: 'record_status',
            name: null,
            prefill: false,
          })
        },
      },
    )
    const controller = new AbortController()
    try {
      const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
      const request = fetch(address + '/api/rpc/admin/ai/startRun', {
        method: 'POST',
        headers: { ...api.headers, 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ json: { ...view(), intent: '查 record_status' } }),
        signal: controller.signal,
      }).catch((error: unknown) => error)
      await vi.waitFor(() => expect(providerSignal?.aborted).toBe(false))
      controller.abort()
      await request
      await vi.waitFor(() => expect(providerSignal?.aborted).toBe(true))
      gate.resolve()
      await api.app.close()
      expect(await db.$count(aiRuns)).toBe(before)
    } finally {
      controller.abort()
      gate.resolve()
      await api.close()
    }
  })

  it('独立助手预留额度失败不发请求，推理期间撤权不再读取数据', async () => {
    await setScope('ALL', false, true, ['dict:read'])
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    const input = { ...view(), intent: '查 record_status' }
    const limited = await build({ AI_DAILY_TOKEN_BUDGET: '1' })
    try {
      expect((await limited.rpc('startRun', input)).statusCode).toBe(429)
      expect(limited.visits).toHaveLength(0)
    } finally {
      await limited.close()
    }
    const revoked = await build({}, { beforeStep: () => setScope('ALL', false, true, []) })
    try {
      const response = await revoked.rpc('startRun', input)
      expect(response.statusCode).toBe(403)
      expect(revoked.visits).toHaveLength(1)
      expect(response.body).not.toContain(SEED_IDS.dictUserStatus)
      expect(await db.$count(aiRuns)).toBe(before)
    } finally {
      await revoked.close()
    }
  })

  it('独立助手在超时后中断提供方，不接受迟到的有效工具响应', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    let cancelled = false
    const api = await build(
      { AI_STREAM_TIMEOUT_MS: '500' },
      {
        doStream: async (_, { abortSignal }) => {
          if (!abortSignal) {
            throw new Error('请求没有下游取消信号')
          }
          if (!abortSignal.aborted) {
            await new Promise<void>((resolve) => {
              abortSignal.addEventListener('abort', () => resolve(), { once: true })
            })
          }
          cancelled = true
          return toolStep('late', 'inspectDictionary', {
            code: 'order_status',
            name: '订单状态',
            prefill: true,
          })
        },
      },
    )
    try {
      const response = await api.rpc('startRun', {
        ...view(),
        intent: '查订单状态，没有就填好表单',
      })
      expect(response.statusCode).toBe(500)
      expect(cancelled).toBe(true)
      expect(api.visits).toHaveLength(1)
      expect(await db.$count(aiRuns)).toBe(before)
      expect(await db.$count(dictTypes, eq(dictTypes.code, 'order_status'))).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('独立助手拒绝普通文本、畸形工具和上游异常，不重试也不生成任务', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    const responses = [
      () =>
        providerStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'pretend' },
          { type: 'text-delta', id: 'pretend', delta: '已新增 order_status' },
          { type: 'text-end', id: 'pretend' },
        ]),
      () =>
        toolStep('inject', 'inspectDictionary', {
          code: 'order_status',
          name: '订单状态',
          prefill: true,
          submit: true,
        }),
      () => Promise.reject(new Error('模拟上游内部错误')),
    ]
    const api = await build({}, { doStream: () => responses.shift()!() })
    try {
      const input = { ...view(), intent: '查订单状态，缺失时填好新增表单' }
      for (let i = 1; i <= 3; i++) {
        // oxlint-disable-next-line no-await-in-loop -- 固定在同一用户的并发限额内依次模拟三种错误。
        const response = await api.rpc('startRun', input)
        expect(response.statusCode).toBe(500)
        expect(response.body).not.toContain('order_status')
        expect(response.body).not.toContain('模拟上游内部错误')
        expect(api.visits).toHaveLength(i)
      }
      expect(await db.$count(aiRuns)).toBe(before)
      expect(await db.$count(dictTypes, eq(dictTypes.code, 'order_status'))).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('独立助手拒绝跨账号、跨视图、伪造结果、过期及撤权回执，查询和预填不会提交记录', async () => {
    await setScope('ALL', false, true, ['dict:read', 'dict:write'])
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(dictTypes)
    const input = { ...view(), intent: '查一下有没有订单状态，没有就帮我填好新增表单' }
    try {
      const start = await api.rpc('startRun', input)
      expect(start.statusCode).toBe(200)
      const draft = AiRunSchema.parse(start.json().json)
      expect(draft.action).toEqual({ type: 'draft', code: 'order_status', name: '订单状态' })
      const submit = reply(draft, { type: 'drafted' })
      const crossActor = await api.rpc('continueRun', submit, {
        ...api.headers,
        cookie: 'better-auth.session_token=ai-admin',
      })
      expect(crossActor.statusCode).toBe(404)
      expect(crossActor.body).not.toContain('order_status')
      expect((await api.rpc('continueRun', { ...submit, tabId: randomUUID() })).statusCode).toBe(
        404,
      )
      expect((await api.rpc('continueRun', { ...submit, viewVersion: 2 })).statusCode).toBe(404)
      expect((await api.rpc('continueRun', { ...submit, callId: randomUUID() })).statusCode).toBe(
        409,
      )
      expect((await api.rpc('continueRun', { ...submit, version: 2 })).statusCode).toBe(409)
      expect((await api.rpc('continueRun', { ...submit, messages: [] })).statusCode).toBe(400)
      const lie = { type: 'saved', id: SEED_IDS.dictUserStatus } as const
      expect((await api.rpc('continueRun', reply(draft, lie))).statusCode).toBe(409)
      await setScope('ALL', false, true, ['dict:read'])
      const revoked = await api.rpc('continueRun', submit)
      expect(revoked.statusCode).toBe(403)
      expect(revoked.body).not.toContain('order_status')
      const [row] = await db.select().from(aiRuns).where(eq(aiRuns.id, draft.runId))
      expect(row).toMatchObject({ version: 1, lastReceiptHash: null })
      await setScope('ALL', false, true, ['dict:read', 'dict:write'])
      const waiting = AiRunSchema.parse((await api.rpc('continueRun', submit)).json().json)
      const unverified = await api.rpc('continueRun', reply(waiting, lie))
      expect(unverified.json().json.action).toEqual({
        type: 'done',
        result: 'unverified',
        code: 'order_status',
      })
      const retry = AiRunSchema.parse((await api.rpc('startRun', input)).json().json)
      expect(retry.runId).not.toBe(draft.runId)
      await db
        .update(aiRuns)
        .set({ expiresAt: Temporal.Instant.fromEpochMilliseconds(0) })
        .where(eq(aiRuns.id, retry.runId))
      expect((await api.rpc('continueRun', reply(retry, { type: 'drafted' }))).statusCode).toBe(409)
      expect(api.visits).toHaveLength(2)
      expect(await db.$count(dictTypes)).toBe(before)
    } finally {
      await api.close()
    }
  })

  it('独立助手在调用模型前核权，已存在的编码仅打开准确 ID，缺少写权限不提供草稿', async () => {
    await setScope('ALL', false, true, [])
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiRuns)
    const input = { ...view(), intent: '查询 record_status' }
    try {
      expect((await api.rpc('startRun', input, { ...api.headers, cookie: '' })).statusCode).toBe(
        401,
      )
      expect((await api.rpc('startRun', input)).statusCode).toBe(403)
      expect(await db.$count(aiRuns)).toBe(before)
      expect(api.visits).toHaveLength(0)
      await setScope('ALL', false, true, ['dict:read'])
      const open = AiRunSchema.parse((await api.rpc('startRun', input)).json().json)
      expect(open.action).toEqual({
        type: 'open',
        id: SEED_IDS.dictUserStatus,
        code: 'record_status',
      })
      const wrong = reply(open, { type: 'opened', id: randomUUID() })
      expect((await api.rpc('continueRun', wrong)).statusCode).toBe(409)
      const opened = reply(open, { type: 'opened', id: SEED_IDS.dictUserStatus })
      expect((await api.rpc('continueRun', opened)).json().json.action.result).toBe('opened')
      const missing = await api.rpc('startRun', { ...view(), intent: '查订单状态，缺失就填表' })
      expect(missing.json().json.action).toEqual({
        type: 'done',
        result: 'notFound',
        code: 'order_status',
      })
      expect(JSON.stringify(api.visits)).not.toContain('通用启停状态')
      expect(JSON.stringify(api.visits)).not.toContain(SEED_IDS.dictUserStatus)
    } finally {
      await api.close()
    }
  })

  it('拒绝无会话、撤权、停用、强制改密、非法来源与未知模型', async () => {
    await setScope('ALL', false, false)
    const api = await build()
    try {
      const payload = aiRequest('验证访问控制')
      expect((await api.chat(payload, { ...api.headers, cookie: '' })).statusCode).toBe(401)
      expect(
        (await api.chat(payload, { ...api.headers, origin: 'http://untrusted.example.test' }))
          .statusCode,
      ).toBe(403)
      expect((await api.chat(payload)).json()).toMatchObject({ code: 'FORBIDDEN' })
      await setScope('ALL')
      await setMember({ status: 'disabled' })
      expect((await api.chat(payload)).json()).toMatchObject({ code: 'ACCOUNT_DISABLED' })
      await setMember({ status: 'active', mustChangePassword: true })
      expect((await api.chat(payload)).json()).toMatchObject({ code: 'PASSWORD_CHANGE_REQUIRED' })
      await setMember({ mustChangePassword: false })
      const unknown = await api.chat(aiRequest('不可用模型', undefined, 'missing'))
      expect(unknown.statusCode).toBe(400)
      expect(unknown.json()).toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(api.visits).toHaveLength(0)
    } finally {
      await api.close()
    }
  })

  it('鉴权混合失败取首个业务错误，只有缺陷与中断时返回安全的 500', async () => {
    const api = await build()
    try {
      const marker = '敏感异常-' + randomUUID()
      const unexpected = Cause.combine(Cause.die(new Error(marker)), Cause.interrupt())
      const failures = Cause.combine(
        Cause.fail(appError('UNAUTHORIZED')),
        Cause.fail(appError('VALIDATION_ERROR')),
      )
      using session = vi.spyOn(await api.runtime.runPromise(AuthService), 'getSession')
      session.mockReturnValueOnce(Effect.failCause(Cause.combine(unexpected, failures)))
      session.mockReturnValueOnce(Effect.failCause(unexpected))
      const mixed = await api.chat(aiRequest('鉴权混合失败'))
      expect(mixed.statusCode).toBe(401)
      expect(mixed.json()).toMatchObject({ code: 'UNAUTHORIZED' })
      const fallback = await api.chat(aiRequest('鉴权异常'))
      expect(fallback.statusCode).toBe(500)
      expect(fallback.json()).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
      expect(mixed.body + fallback.body).not.toContain(marker)
      expect(api.visits).toHaveLength(0)
    } finally {
      await api.close()
    }
  })

  it('查询其他部门人员时按登录人部门过滤，并在分页前应用数据权限', async () => {
    await setScope('ALL')
    const api = await build({ AI_REDACT_FIELDS: '' })
    const db = await dbRuntime.runPromise(DbService)
    const { deptHq } = SEED_IDS
    const unassignedId = randomUUID()
    try {
      await db.adapterDb
        .insert(users)
        .values({ id: unassignedId, name: '未分配部门账号', username: 'unassigned-user' })
      const query = (input: Record<string, unknown>) =>
        api.chat({
          ...aiRequest(`/tool queryUsers ${JSON.stringify(input)}`),
          browserPageRead: true,
        })
      const result = async (input: Record<string, unknown>) => {
        const response = await query(input)
        expect(response.statusCode).toBe(200)
        expect(frames(response.body).map(({ type }) => type)).not.toContain('data-page-read')
        const output = frames(response.body).find(({ type }) => type === 'tool-output-available')
        const card = liveCard(output?.output)
        expect(card).toMatchObject({ toolName: 'queryUsers', visibility: 'current' })
        return card.visibility === 'current' ? card.result : null
      }
      expect(await result({ excludeDepartmentId: 'current', pageSize: 1 })).toMatchObject({
        items: [expect.objectContaining({ name: '系统超管', username: 'admin' })],
        pagination: { total: 1 },
      })
      const lastPrompt = JSON.stringify(api.visits.at(-1)?.payload.prompt)
      for (const field of ['username', 'departmentName', 'roleCodes']) {
        expect(lastPrompt).toContain(`"${field}"`)
      }
      const redacted = await build({ AI_REDACT_FIELDS: 'username' })
      try {
        await redacted.chat(aiRequest('/tool queryUsers {}'))
        const prompt = JSON.stringify(redacted.visits[1]?.payload.prompt)
        expect(prompt).not.toContain('"username"')
        expect(prompt).toContain('"roleCodes"')
      } finally {
        await redacted.close()
      }
      expect(await result({ excludeDepartmentId: 'current', page: 2, pageSize: 1 })).toMatchObject({
        items: [],
        pagination: { total: 1 },
      })
      expect(await result({ excludeDepartmentId: deptHq })).toMatchObject({
        items: [expect.objectContaining({ name: '研发成员', username: 'member' })],
        pagination: { total: 1 },
      })

      await setScope('DEPT_ONLY')
      expect(await result({ excludeDepartmentId: 'current' })).toMatchObject({
        items: [],
        pagination: { total: 0 },
      })

      await setScope('ALL')
      await setMember({ departmentId: null })
      expect(await result({ excludeDepartmentId: 'current' })).toEqual({
        status: 'department_required',
      })
      expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).toContain('department_required')
    } finally {
      await setMember({ departmentId: deptRd })
      await setScope('ALL')
      await db.adapterDb.delete(users).where(eq(users.id, unassignedId))
      await api.close()
    }
  })

  it('先发会话帧并暴露跨域响应头，同策略切换记录各轮模型，跨策略隔离', async () => {
    await setScope('ALL')
    const api = await build({ AI_REDACT_FIELDS: 'pageSecret' })
    const fallback = await build({
      AI_DEFAULT_MODEL: 'other',
      AI_MODELS_JSON: JSON.stringify(models.filter(({ id }) => id === 'other')),
    })
    try {
      const first = await api.chat(aiRequest('查用户，旧问题哨兵'))
      expect(first.statusCode).toBe(200)
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      expect(first.headers['x-ai-conversation-id']).toBe(id)
      expect(first.headers['x-vercel-ai-ui-message-stream']).toBe('v1')
      expect(first.body).toContain('data: [DONE]')
      expect(first.headers['access-control-expose-headers']).toContain('X-Ai-Conversation-Id')
      expect(first.body).toContain('tool-output-available')
      expect(first.body).toContain('admin@verluma.dev')
      expect(JSON.stringify(api.visits)).not.toContain('admin@verluma.dev')

      const second = await api.chat(aiRequest('本轮追问', id, 'reasoning'))
      expect(sessionFrame.parse(frames(second.body)[0]).data.conversationId).toBe(id)
      expect(second.body).toContain('reasoning-delta')
      const db = await dbRuntime.runPromise(DbService)
      const rows = await db.adapterDb
        .select()
        .from(aiMessages)
        .where(eq(aiMessages.conversationId, id))
        .orderBy(asc(aiMessages.sequence))
      expect(rows.filter(({ role }) => role === 'assistant').map(({ modelId }) => modelId)).toEqual(
        ['fast', 'reasoning'],
      )
      expect(rows[3]?.sourceExecutionIds).toEqual(rows[1]?.sourceExecutionIds)
      const rejected = await api.chat(aiRequest('策略冲突', id, 'other'))
      expect(rejected.statusCode).toBe(409)
      expect(rejected.json()).toMatchObject({ code: 'CONFLICT' })
      expect(api.visits.filter((visit) => visit.id === 'other')).toHaveLength(0)
      expect((await fallback.chat(aiRequest('默认回退冲突', id))).statusCode).toBe(409)
      expect(fallback.visits).toHaveLength(0)

      const fresh = await api.chat(aiRequest('全新提问', undefined, 'other'))
      expect(sessionFrame.parse(frames(fresh.body)[0]).data.conversationId).not.toBe(id)
      // 系统指引本身会提及 queryUsers。新会话只应带入本次提问，不能带入旧工具调用和结果。
      const prompt = api.visits.at(-1)!.payload.prompt
      expect(prompt.map((message) => message.role)).toEqual(['system', 'user'])
      expect(JSON.stringify(prompt)).not.toContain('旧问题哨兵')
      expect(JSON.stringify(prompt[1])).toContain('全新提问')
      expect(JSON.stringify(prompt[1])).not.toContain('queryUsers')
      await setMember({ departmentId: deptOps })
      expect((await api.chat(aiRequest('尝试续聊', id))).statusCode).toBe(409)
      const archived = await db.adapterDb
        .select()
        .from(aiConversations)
        .where(eq(aiConversations.id, id))
      expect(archived[0]).toMatchObject({
        status: 'archived',
        messageCount: 4,
        totalInputTokens: 96,
        totalOutputTokens: 36,
      })
    } finally {
      await setMember({ departmentId: deptRd })
      await api.close()
      await fallback.close()
    }
  })

  it.each(['SELF_ONLY', 'revoke'] as const)(
    '使用真实出站请求验证权限变为 %s 时不会重放旧工具与派生答案',
    async (scope) => {
      await setScope('ALL')
      await setMember({ name: personalName, email: personalEmail })
      const db = await dbRuntime.runPromise(DbService)
      await db.adapterDb
        .update(users)
        .set({ name: nonVisibleUser })
        .where(eq(users.id, userSuperAdmin))
      const api = await build({ AI_REDACT_FIELDS: 'pageSecret' })
      try {
        const first = await api.chat(aiRequest('查用户'))
        const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
        expect(first.body).toContain(nonVisibleUser)
        expect(first.body).toContain(personalEmail)
        expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).toContain(nonVisibleUser)
        expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).not.toContain(personalEmail)

        await api.chat(aiRequest('概括上一轮', id))
        const sent = api.visits.at(-1)?.payload
        expect(JSON.stringify(sent?.prompt)).toContain(nonVisibleUser)
        expect(JSON.stringify(sent?.tools)).toBe(JSON.stringify(api.visits[0]?.payload.tools))
        expect(sent?.prompt[0]).toEqual(api.visits[0]?.payload.prompt[0])

        await setScope('SELF_ONLY', scope !== 'revoke')
        const response = await api.chat(aiRequest('回答我的问题', id))
        expect(response.statusCode).toBe(200)
        expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).not.toContain(nonVisibleUser)
        const history = await api.rpc('listMessages', { id })
        expect(history.statusCode).toBe(200)
        expect(history.body).not.toContain(nonVisibleUser)
        expect(history.body).toContain('历史业务数据已隐藏')
        const canRead = scope === 'SELF_ONLY'
        expect(history.body).not.toContain(personalEmail)
        expect(history.body).not.toContain('当前可见结果')
        expect(JSON.stringify(api.visits.at(-1)?.payload.tools).includes('queryUsers')).toBe(
          canRead,
        )
        const scoped = await api.chat(aiRequest('查用户', id))
        expect(scoped.body.includes(personalEmail)).toBe(canRead)
        const outbound = JSON.stringify(api.visits.at(-1)?.payload.prompt)
        expect(outbound).toContain(personalName)
        expect(outbound).not.toContain(personalEmail)
        expect(outbound).not.toContain(nonVisibleUser)
      } finally {
        await setMember({ name: '研发成员', email: 'member@verluma.dev' })
        await db.adapterDb
          .update(users)
          .set({ name: '系统超管' })
          .where(eq(users.id, userSuperAdmin))
        await api.close()
      }
    },
  )

  it.each([
    { boundary: '查询前', change: 'scope' },
    { boundary: '查询前', change: 'permission' },
    { boundary: '查询前', change: 'disabled' },
    { boundary: '查询前', change: 'transfer' },
    { boundary: '模型下一步前', change: 'scope' },
    { boundary: '模型下一步前', change: 'permission' },
  ])(
    '流开始后在 $boundary 更新权限状态 $change 时中止越权读工具和出站',
    async ({ boundary, change }) => {
      await setScope('ALL')
      const changeAuthority = async () => {
        switch (change) {
          case 'scope':
            return setScope('SELF_ONLY')
          case 'permission':
            return setScope('ALL', false)
          case 'disabled':
            return setMember({ status: 'disabled' })
          case 'transfer':
            return setMember({ departmentId: deptOps })
        }
      }
      const beforeTool = boundary === '查询前'
      const api = await build(
        {},
        {
          beforeTool: async () => {
            if (beforeTool) {
              await changeAuthority()
            }
          },
          beforeStep: async (step) => {
            if (!beforeTool && step === 1) {
              await changeAuthority()
            }
          },
        },
      )
      try {
        const response = await api.chat(aiRequest('查用户'))
        expect(response.statusCode).toBe(200)
        expect(api.visits).toHaveLength(1)
        expect(JSON.stringify(api.visits[0]?.payload)).not.toContain(userSuperAdmin)
        expect(frames(response.body)).toContainEqual(expect.objectContaining({ type: 'error' }))
        const db = await dbRuntime.runPromise(DbService)
        const conversationId = sessionFrame.parse(frames(response.body)[0]).data.conversationId
        const tools = await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.conversationId, conversationId))
        expect(tools).toMatchObject([
          { executionStatus: beforeTool ? 'failed' : 'succeeded', toolName: 'queryUsers' },
        ])
        expect(response.body.includes(userSuperAdmin)).toBe(!beforeTool)
      } finally {
        await setMember({ status: 'active', departmentId: deptRd })
        await api.close()
      }
    },
  )

  it('撤权后即使主体缓存仍有读取权，权限复核和新聊天也不沿用旧权限', async () => {
    await setScope('SELF_ONLY', true, true, ['role:read'])
    const api = await build()
    try {
      const cached = await api.runtime.runPromise(loadPrincipalFromDb(userMember, true))
      const redis = Context.get(await api.runtime.context(), RedisService)
      vi.spyOn(redis, 'getPrincipalCache').mockReturnValue(
        Effect.succeed({ key: 'stale', raw: JSON.stringify(cached) }),
      )
      const me = () =>
        api.app.inject({
          method: 'POST',
          url: '/api/rpc/admin/auth/me',
          headers: api.headers,
          payload: {},
        })
      expect((await me()).json().json.permissions).toContain('role:read')
      await setScope('SELF_ONLY')
      expect((await me()).json().json.permissions).not.toContain('role:read')
      const response = await api.chat(aiRequest('核实我的菜单权限'))
      expect(response.statusCode).toBe(200)
      expect(api.visits).toHaveLength(1)
      expect(JSON.stringify(api.visits[0]?.payload.tools)).not.toContain('diagnoseMenuAccess')
      expect(JSON.stringify(api.visits[0]?.payload)).toContain('没有此工具时直接说明无法核实')
      const id = sessionFrame.parse(frames(response.body)[0]).data.conversationId
      await setScope('SELF_ONLY', true, false)
      expect((await api.rpc('listMessages', { id })).statusCode).toBe(403)
      await setScope('SELF_ONLY', true, true, ['role:read'])
      expect((await api.rpc('listMessages', { id })).statusCode).toBe(200)
    } finally {
      await api.close()
    }
  })

  // 每组独占应用与真实语义的配额替身，避免同一用户的分钟用量在场景间累积。
  const firstSkill = createFeatureAiCapabilities().flatMap((group) => group.skills ?? [])[0]
  type ReadCase = [tool: string, input: object, cardArgs?: object]
  const readCases: Array<[string, ReadCase[]]> = [
    [
      '账号与组织',
      [
        ['getUserDetail', { id: userMember }],
        ['diagnoseMenuAccess', { id: userMember, pathname: '/system/users' }],
        ['queryDepartmentLevel', {}, { level: 'root' }],
        ['queryDepartments', {}],
        ['queryRoles', {}],
        ['queryRoles', { id: roleMember }],
        ['queryUsers', {}],
        ['queryOrgMetrics', { metric: 'users_by_department' }],
      ],
    ],
    [
      '字典与参数',
      [
        ['findDictTypeByCode', { code: 'record_status' }],
        ...(firstSkill
          ? [['readBusinessSkill', { name: firstSkill.name }] satisfies [string, object]]
          : []),
        ['queryDictItems', { dictTypeId: SEED_IDS.dictUserStatus }],
        ['queryDictTypes', {}],
        ['queryDictTypes', { id: SEED_IDS.dictUserStatus }],
        ['queryParams', {}],
        ['queryParams', { key: 'sys.ai_conversation_retention_days' }],
      ],
    ],
    [
      '看板与审计',
      [
        ['queryAuditLogs', {}],
        ['queryAuditLogs', { kind: 'login' }],
        ['queryDashboardStats', {}],
        ['queryDashboardStats', { scope: 'audit' }],
        ...(moduleAvailable('ops')
          ? ([
              ['queryDashboardStats', { scope: 'ops', range: '7d' }, { scope: 'ops' }],
              ['queryOpsStatus', {}],
              ['queryOpsStatus', { kind: 'cache' }],
              ['queryOpsStatus', { kind: 'webhooks', keyword: 'example' }, { kind: 'webhooks' }],
            ] satisfies ReadCase[])
          : []),
      ],
    ],
  ]
  it.each(readCases)('只读工具调用真实管理过程（%s）', async (_, inputs) => {
    await setScope('ALL')
    const api = await build()
    const adminHeaders = { ...api.headers, cookie: 'better-auth.session_token=ai-admin' }
    try {
      for (const [tool, input, cardArgs = null] of inputs) {
        // oxlint-disable-next-line no-await-in-loop -- 共用同一用户的限流状态，逐次校验管理过程。
        const response = await api.chat(
          aiRequest(`/tool ${tool} ${JSON.stringify(input)}`),
          adminHeaders,
        )
        expect({ tool, status: response.statusCode }).toEqual({ tool, status: 200 })
        const out = frames(response.body).find(({ type }) => type === 'tool-output-available')
        const card = liveCard(out?.output)
        expect(card).toHaveProperty('args', cardArgs)
        expect(card).toMatchObject({
          toolName: tool,
          visibility: 'current',
          approvalStatus: 'not_required',
        })
      }
      const defs = api.visits[0]?.payload.tools?.flatMap((tool) =>
        tool.type === 'function' ? [tool.name] : [],
      )
      expect(defs).toEqual(defs?.toSorted())
      expect(defs).toEqual(expect.arrayContaining([...new Set(inputs.map(([name]) => name))]))
    } finally {
      await api.close()
    }
  })

  it('普通成员查询看板审计子接口时按 Cedar 权限返回可恢复错误', async () => {
    await setScope('ALL')
    const api = await build()
    try {
      const rejected = await api.chat(aiRequest('/tool queryDashboardStats {"scope":"audit"}'))
      expect(rejected.statusCode).toBe(200)
      expect(frames(rejected.body)).toContainEqual(
        expect.objectContaining({
          type: 'tool-output-available',
          output: expect.objectContaining({
            kind: 'recoverable_error',
            error: expect.objectContaining({ code: 'PERMISSION_DENIED' }),
          }),
        }),
      )
    } finally {
      await api.close()
    }
  })

  it.each([
    { reasoningTag: '', cacheUsage: { prompt_cache_hit_tokens: 42 }, cacheRead: 126 },
    {
      reasoningTag: 'think',
      cacheUsage: { prompt_tokens_details: { cached_tokens: 0 } },
      cacheRead: 0,
    },
  ])(
    '兼容接口处理三步工具流与推理标签「$reasoningTag」并结算用量',
    async ({ reasoningTag, cacheUsage, cacheRead }) => {
      await setScope('ALL')
      const requests: Array<z.output<typeof providerRequest>> = []
      const providerRequest = z.object({
        messages: z.array(
          z.object({
            role: z.string(),
            content: z.string().nullish(),
            reasoning_content: z.string().optional(),
          }),
        ),
        stream_options: z.object({ include_usage: z.literal(true) }),
      })
      const upstream = Fastify({ logger: false })
      upstream.post('/v1/chat/completions', async (request, reply) => {
        const body = providerRequest.parse(request.body)
        requests.push(body)
        const finalStep = requests.length === 3
        const delta = finalStep
          ? { content: '查询完成。' }
          : {
              tool_calls: [
                {
                  index: 0,
                  id: `compatible-tool-${requests.length}`,
                  type: 'function',
                  function: { name: 'queryUsers', arguments: '{}' },
                },
              ],
            }
        const reasoning = reasoningTag
          ? [{ content: '<thi' }, { content: 'nk>兼容接口推理片段</th' }, { content: 'ink>' }]
          : [{ reasoning_content: '兼容接口推理片段' }]
        const chunks = [
          ...reasoning.map((part) => ({ choices: [{ index: 0, delta: part }] })),
          { choices: [{ index: 0, delta, finish_reason: finalStep ? 'stop' : 'tool_calls' }] },
          {
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 12, ...cacheUsage },
          },
        ]
        return reply
          .type('text/event-stream')
          .send(
            chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') +
              'data: [DONE]\n\n',
          )
      })
      const address = await upstream.listen({ host: '127.0.0.1', port: 0 })
      const api = await build({
        AI_MODELS_JSON: JSON.stringify([
          {
            ...models[1],
            provider: 'openai-compatible',
            reasoningTag,
            baseUrl: address + '/v1',
            apiKey: 'fixture-api-key-sentinel',
          },
        ]),
      })
      try {
        const response = await api.chat(aiRequest('查询用户'))
        expect(response.statusCode).toBe(200)
        const chunks = frames(response.body)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'reasoning-delta' }))
        expect(chunks.filter(({ type }) => type === 'tool-output-available')).toHaveLength(2)
        expect(chunks).toContainEqual(
          expect.objectContaining({ type: 'text-delta', delta: '查询完成。' }),
        )
        expect(response.body).not.toContain('<think>')
        expect(response.body).not.toContain('fixture-api-key-sentinel')
        expect(requests).toHaveLength(3)
        const id = sessionFrame.parse(chunks[0]).data.conversationId
        const history = await api.rpc('listMessages', { id })
        expect(history.statusCode).toBe(200)
        expect(history.json().json.items[0].content).toMatchObject({
          contextUsage: { modelId: 'reasoning', usedTokens: 112 },
        })
        expect(
          requests.map(({ messages }) => messages.filter(({ role }) => role === 'tool').length),
        ).toEqual([0, 1, 2])
        expect(requests.map(({ messages }) => messages[0])).toEqual(
          Array.from({ length: 3 }, () => ({
            role: 'system',
            content: AI_SYSTEM_PROMPT,
          })),
        )
        expect(
          requests[1]?.messages.find(({ role }) => role === 'assistant')?.reasoning_content,
        ).toBe('兼容接口推理片段')
        await vi.waitFor(() =>
          expect(
            events.findLast((event) => event.fields.aiModelId === 'reasoning')?.fields,
          ).toMatchObject({
            aiUsage: { input: 300, output: 36, cacheRead },
          }),
        )
      } finally {
        await api.close()
        await upstream.close()
      }
    },
  )

  type ChatApi = Awaited<ReturnType<typeof build>>
  type PageRequest = z.output<typeof AiPageReadRequestSchema>
  const usersPath = '/system/users'
  function scriptedChat(...steps: Array<() => ReturnType<typeof toolStep>>) {
    return build(
      {},
      {
        doStream: () => {
          const step = steps.shift()
          if (!step) {
            throw new Error('超出预期的模型调用次数')
          }
          return step()
        },
      },
    )
  }

  async function writeCount(conversationId: string) {
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    return db.$count(
      aiToolExecutions,
      and(
        eq(aiToolExecutions.conversationId, conversationId),
        eq(aiToolExecutions.riskTier, 'write'),
      ),
    )
  }

  const pageMessage = (text: string, conversationId?: string, pathname = usersPath) => ({
    ...aiRequest(text, conversationId),
    browserPageRead: true as const,
    pageProtocol: 2 as const,
    pageView: view(),
    routeContext: { pathname },
  })
  const filterResult = (activeFilters: Record<string, string>) => ({
    status: 'available' as const,
    pathname: usersPath,
    title: '用户管理',
    activeFilters,
  })
  const active = { status: 'active' }
  const filterActive = { pathname: usersPath, set: active }

  function providePage(
    api: ChatApi,
    { requestId, navigation }: PageRequest,
    result: AiPageReadResult,
    override: Partial<NonNullable<z.output<typeof AiPageReadResponseSchema>['navigation']>> = {},
    cookie = api.headers.cookie,
  ) {
    return api.app.inject({
      method: 'POST',
      url: '/api/ai/chat',
      headers: { ...api.headers, cookie },
      payload: {
        trigger: 'provide-page-context',
        requestId,
        navigation: navigation && {
          conversationId: navigation.conversationId,
          taskId: navigation.taskId,
          callId: navigation.callId,
          activationId: navigation.activationId,
          ready: result.status === 'unavailable' ? 'unavailable' : navigation.waitFor,
          ...override,
        },
        result,
      },
    })
  }

  // inject 会一直等到流关闭。用本地 HTTP 逐帧接收请求，回传仍走同一应用的认证和订阅。
  async function pageChat(
    api: ChatApi,
    payload: Parameters<ChatApi['chat']>[0],
    respond: (
      request: PageRequest,
      abort: AbortController,
    ) => Promise<AiPageReadResult | null> | AiPageReadResult,
  ) {
    const address = api.app.server.listening
      ? api.app.listeningOrigin
      : await api.app.listen({ host: '127.0.0.1', port: 0 })
    const abort = new AbortController()
    try {
      const response = await fetch(address + '/api/ai/chat', {
        method: 'POST',
        headers: { ...api.headers, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abort.signal,
      })
      expect(response.status).toBe(200)
      const stream: ReturnType<typeof frames> = []
      const requests: PageRequest[] = []
      let pending = ''
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      read: for (;;) {
        const { value, done } = await reader.read()
        if (done) {
          break
        }
        pending += value
        const end = pending.lastIndexOf('\n') + 1
        for (const frame of frames(pending.slice(0, end))) {
          stream.push(frame)
          if (frame.type !== 'data-page-read') {
            continue
          }
          const request = AiPageReadRequestSchema.parse(frame.data)
          requests.push(request)
          const result = await respond(request, abort)
          if (!result) {
            break read
          }
          expect((await providePage(api, request, result)).statusCode).toBe(204)
        }
        pending = pending.slice(end)
      }
      const { conversationId } = sessionFrame.parse(stream[0]).data
      const text = stream
        .filter((frame) => frame.type === 'text-delta')
        .map((frame) => frame.delta)
        .join('')
      return { stream, requests, conversationId, text }
    } finally {
      abort.abort()
    }
  }

  function unexpectedPageRequest(request: PageRequest): never {
    throw new Error('不应请求页面操作 ' + JSON.stringify(request))
  }

  it('问答与跨页筛选获得相同工具，只有模型实际选择筛选时发出页面请求', async () => {
    await setScope('ALL')
    const api = await scriptedChat(
      () => textStep('启用表示账号可用。', stepUsage(10, 2)),
      () => toolStep('apply', 'applyPageFilters', filterActive),
    )
    try {
      const ask = await pageChat(
        api,
        pageMessage('不要操作，已启动用户是什么意思？', undefined, '/dashboard'),
        unexpectedPageRequest,
      )
      expect(ask.text).toContain('账号可用')
      const action = await pageChat(
        api,
        pageMessage('帮我打开用户管理筛选已启动用户', undefined, '/dashboard'),
        () => filterResult(active),
      )
      expect(action.requests).toMatchObject([
        { pathname: usersPath, navigation: { inherit: true, search: active } },
      ])
      expect(action.text).toContain('仅显示启用账号')
      expect(api.visits[0]?.payload.tools).toEqual(api.visits[1]?.payload.tools)
    } finally {
      await api.close()
    }
  })

  it('从看板追问在页面筛选，模型引用原查询并明确跨页后拿到列表回执', async () => {
    await setScope('ALL')
    const api = await scriptedChat(
      () => toolStep('query', 'queryUsers', active),
      () => textStep('见查询结果', stepUsage(12, 3)),
      () =>
        toolStep('apply', 'applyPageFilters', {
          ...filterActive,
          source: 'previous',
          allowCrossPage: true,
        }),
    )
    try {
      const first = await pageChat(
        api,
        pageMessage('查启用账号', undefined, '/dashboard'),
        unexpectedPageRequest,
      )
      const task = pageMessage('帮我从页面中筛选', first.conversationId, '/dashboard')
      const result = await pageChat(api, task, () => filterResult(active))
      expect(result.requests).toMatchObject([
        { pathname: usersPath, navigation: { waitFor: 'list', inherit: true, search: active } },
      ])
      expect(result.text).toContain('仅显示启用账号')
      expect(await writeCount(first.conversationId)).toBe(0)
    } finally {
      await api.close()
    }
  })

  function priorUserQuery(scope?: string) {
    return scriptedChat(
      () => toolStep('query', 'queryUsers', { status: 'disabled', pageSize: 50 }),
      () => textStep('见查询结果', stepUsage(12, 3)),
      () =>
        toolStep('ask', 'applyPageFilters', {
          pathname: usersPath,
          set: { status: 'disabled' },
          scope: 'clarify',
          source: 'previous',
        }),
      () =>
        scope
          ? toolStep('resume', 'applyPageFilters', {
              pathname: usersPath,
              set: { status: 'disabled' },
              scope,
              source: 'pending',
            })
          : toolStep('cancel', 'cancelClarification', {}),
    )
  }

  async function confirmPriorScope(api: ChatApi) {
    const first = await pageChat(api, pageMessage('查所有可见的停用账号'), unexpectedPageRequest)
    const task = pageMessage('把刚才的结果放到用户管理，先确认范围', first.conversationId)
    const ask = await pageChat(api, task, () => ({ status: 'unavailable', reason: 'scope' }))
    const clarification = clarificationFrom(ask.stream)
    expect(ask.requests).toMatchObject([
      {
        pathname: usersPath,
        navigation: { confirmScope: true, inherit: false, search: { status: 'disabled' } },
      },
    ])
    expect(api.visits).toHaveLength(3)
    return (text: string) => ({
      ...pageMessage(text, first.conversationId),
      pageView: task.pageView,
      clarification,
    })
  }

  it.each(['所有可见用户', '当前列表'])(
    '查询后先确认范围，原状态和选择的范围都生效 %s',
    async (reply) => {
      await setScope('ALL')
      const api = await priorUserQuery(reply === '当前列表' ? 'current' : 'all')
      try {
        const next = await confirmPriorScope(api)
        const all = reply === '所有可见用户'
        const selected = await pageChat(api, next(reply), () =>
          filterResult({ status: 'disabled', ...(!all && { departmentId: deptRd }) }),
        )
        expect(selected.requests).toMatchObject([
          {
            pathname: usersPath,
            navigation: {
              inherit: !all,
              search: { status: 'disabled', ...(all && { view: 'all' }) },
            },
          },
        ])
        expect(selected.text).toContain('仅显示停用账号')
        expect(await writeCount(selected.conversationId)).toBe(0)
      } finally {
        await api.close()
      }
    },
  )

  it('查询后先确认范围，改口只回答后旧选项失效', async () => {
    await setScope('ALL')
    const api = await priorUserQuery()
    try {
      const next = await confirmPriorScope(api)
      const cancelled = await pageChat(api, next('算了，只在这里回答'), unexpectedPageRequest)
      expect(cancelled.stream.some((frame) => frame.type === 'data-clarification-cleared')).toBe(
        true,
      )
      const stale = await pageChat(api, next('所有可见用户'), unexpectedPageRequest)
      expect(stale.text).toContain('没有匹配的待答任务')
      expect(await writeCount(stale.conversationId)).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('模型选好页面工具后撤权，告知本轮已停止且不下发页面动作', async () => {
    await setScope('ALL')
    const api = await build(
      {},
      {
        doStream: async () => {
          await setScope('ALL', false)
          return toolStep('apply', 'applyPageFilters', filterActive)
        },
      },
    )
    try {
      const result = await pageChat(
        api,
        pageMessage('在用户管理页面筛选启用账号'),
        unexpectedPageRequest,
      )
      expect(result.text).toMatch(/停止|中断/)
      expect(result.text).not.toMatch(/启用|已应用/)
    } finally {
      await api.close()
      await setScope('ALL')
    }
  })

  it('U01 启用账号查询后追问筛选，重复确认不重放上轮动作', async () => {
    await setScope('ALL')
    const api = await scriptedChat(
      () => toolStep('query', 'queryUsers', active),
      () => textStep('见查询结果', stepUsage(12, 3)),
      () => toolStep('apply', 'applyPageFilters', filterActive),
      () => textStep('沿用已核实的条件', stepUsage(12, 3)),
    )
    try {
      const pageView = view()
      const first = await api.chat({ ...pageMessage('查启用账号'), pageView })
      const stream = frames(first.body)
      const { conversationId } = sessionFrame.parse(stream[0]).data
      const output = stream.find((frame) => frame.type === 'tool-output-available')
      expect(liveCard(output?.output)).toMatchObject({
        toolName: 'queryUsers',
        visibility: 'current',
        result: { items: expect.arrayContaining([expect.objectContaining(active)]) },
      })
      expect(first.body).not.toContain('data-page-read')
      expect(api.visits).toHaveLength(2)
      const task = { ...pageMessage('帮我从页面中筛选', conversationId), pageView }
      const turn = await pageChat(api, task, () => filterResult(active))
      expect(turn.requests).toMatchObject([
        {
          pathname: usersPath,
          field: 'filters',
          navigation: { taskId: task.message.id, conversationId, waitFor: 'list', search: active },
        },
      ])
      expect(turn.requests[0]?.navigation?.search).toEqual(active)
      expect(turn.text).toMatch(/启用/)
      expect(api.visits).toHaveLength(3)
      const call = api.visits[2]!.payload
      expect(call.tools?.map((tool) => tool.name)).toContain('applyPageFilters')
      expect(call.prompt[0]?.content).toContain('applyPageFilters')
      expect(call.tools?.map((tool) => tool.name)).not.toContain('navigateToPage')
      expect(JSON.stringify(call.prompt)).toContain('active')
      expect(JSON.stringify(call.prompt)).not.toContain(pageView.tabId)
      await pageChat(
        api,
        { ...pageMessage('我要你帮我筛选', conversationId), pageView },
        unexpectedPageRequest,
      )
      expect(api.visits).toHaveLength(4)
      expect(JSON.stringify(api.visits[3]?.payload.prompt)).toContain(turn.text)
      expect(await writeCount(conversationId)).toBe(0)
    } finally {
      await api.close()
    }
  })

  it('U02 仅回答仍能查询，模型强发页面工具也不触发动作', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await scriptedChat(
      () => toolStep('query', 'queryUsers', active),
      () => textStep('见结果卡片', stepUsage(12, 3)),
      () => toolStep('force', 'applyPageFilters', filterActive),
      () => toolStep('write', 'createNoticeDraft', { title: '仅回答', content: '不应生成' }),
    )
    try {
      const only = (text: string) =>
        pageChat(
          api,
          { ...pageMessage(text), answerOnly: true, selectionView: view() },
          unexpectedPageRequest,
        )
      const first = await only('只在聊天里列出启用用户')
      const output = first.stream.find((frame) => frame.type === 'tool-output-available')
      expect(liveCard(output?.output)).toMatchObject({
        toolName: 'queryUsers',
        visibility: 'current',
        result: { items: expect.arrayContaining([expect.objectContaining(active)]) },
      })
      const forced = await only('帮我筛选启用账号')
      const write = await only('创建公告草稿，标题是仅回答，内容是不应生成')
      expect(await writeCount(write.conversationId)).toBe(0)
      expect(JSON.stringify([...first.stream, ...forced.stream, ...write.stream])).not.toMatch(
        /data-(?:proposal|user-selection|disable-selection|form-run|page-run)|navigateToPage/,
      )
      expect(api.visits).toHaveLength(4)
      const tools = api.visits.flatMap(
        ({ payload }) => payload.tools?.map((tool) => tool.name) ?? [],
      )
      for (const name of [
        'openPage',
        'applyPageFilters',
        'selectDisabledUsers',
        'proposeChange',
        'setUserStatus',
        'createNoticeDraft',
      ]) {
        expect(tools).not.toContain(name)
      }
    } finally {
      await api.close()
    }
  })

  it.each(['给出', '统计'])(
    'U03/05/06 当前页筛选并%s总数，按实际部门和关键词复核人数',
    async (verb) => {
      await setScope('ALL')
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const keyword = 'scoped-' + randomUUID().slice(0, 8)
      const ids = Array.from({ length: 12 }, () => randomUUID())
      const api = await scriptedChat(() =>
        toolStep('filter', 'applyPageFilters', {
          ...filterActive,
          scope: 'current',
          allowCrossPage: false,
          count: true,
        }),
      )
      try {
        await insertTestUsersAsync(
          db,
          ids.map((id, i) => ({
            id,
            name: '测试账号',
            username: keyword + '-' + i,
            departmentId: i < 4 ? deptRd : deptOps,
            status: i === 3 ? 'disabled' : 'active',
          })),
        )
        const task = pageMessage('不用跳转，直接在当前页筛选启用账号并' + verb + '总数')
        const filters = { ...active, departmentId: deptRd, keyword }
        const turn = await pageChat(api, task, () => filterResult(filters))
        expect(turn.requests).toMatchObject([
          {
            pathname: usersPath,
            field: 'filters',
            navigation: { search: active, inherit: true, waitFor: 'list' },
          },
          { pathname: usersPath, field: 'filters' },
        ])
        expect(turn.requests[1]?.navigation).toBeUndefined()
        expect(turn.requests[1]?.requestId).not.toBe(turn.requests[0]?.requestId)
        expect(turn.text).toMatch(/\b3\s*人/)
        expect(turn.text).not.toContain(keyword)
        expect(api.visits).toHaveLength(1)
      } finally {
        await db.delete(users).where(inArray(users.id, ids))
        await api.close()
      }
    },
  )

  it('U05 脱敏 total 时筛选成功也不把人数写入聊天、回放或下轮历史', async () => {
    await setScope('ALL')
    let step = 0
    const api = await build(
      { AI_REDACT_FIELDS: 'total' },
      {
        doStream: () =>
          step++ === 0
            ? toolStep('filter', 'applyPageFilters', { ...filterActive, count: true })
            : textStep('收到', stepUsage(10, 2)),
      },
    )
    try {
      const task = pageMessage('在用户管理页面筛选启用账号并给出总数')
      const turn = await pageChat(api, task, () => filterResult(active))
      expect(turn.requests[0]?.navigation).toMatchObject({ search: active, waitFor: 'list' })
      expect(turn.text).toMatch(/启用|筛选/)
      const hidden = /\d+\s*人|"total\\?"\s*:\s*\d+/
      expect(turn.text).not.toMatch(hidden)
      expect(JSON.stringify(turn.stream)).not.toMatch(hidden)
      const history = await api.rpc('listMessages', { id: turn.conversationId })
      expect(history.statusCode).toBe(200)
      expect(history.body).toContain(turn.text)
      expect(history.body).not.toMatch(hidden)
      await pageChat(
        api,
        { ...task, ...aiRequest('刚才做了什么？', turn.conversationId) },
        unexpectedPageRequest,
      )
      expect(api.visits).toHaveLength(2)
      const prompt = JSON.stringify(api.visits[1]?.payload.prompt)
      expect(prompt).toContain(turn.text)
      expect(prompt).not.toMatch(hidden)
    } finally {
      await api.close()
    }
  })

  it('U06 明确拒绝切到所有可见用户时不能按模型的 all 扩大范围', async () => {
    await setScope('ALL')
    const api = await scriptedChat(() =>
      toolStep('force', 'applyPageFilters', { ...filterActive, scope: 'all' }),
    )
    try {
      const turn = await pageChat(
        api,
        pageMessage('只在当前部门筛启用账号，不要切到所有可见用户'),
        unexpectedPageRequest,
      )
      expect(api.visits).toHaveLength(1)
      expect(api.visits[0]?.payload.tools?.map((tool) => tool.name)).toContain('applyPageFilters')
      expect(turn.text).not.toMatch(/已(?:按|筛选|应用|打开)/)
      expect(turn.stream.some(({ type }) => type === 'data-clarification')).toBe(false)
    } finally {
      await api.close()
    }
  })

  function clarificationFrom(stream: ReturnType<typeof frames>) {
    const events = stream.filter((frame) => frame.type === 'data-clarification')
    expect(events).toMatchObject([{ transient: true }])
    return AiClarificationPointerSchema.parse(events[0]?.data)
  }

  function scopeChat(pathname = usersPath, scope?: string) {
    return scriptedChat(
      () =>
        toolStep('ask', 'applyPageFilters', {
          ...filterActive,
          scope: 'clarify',
          count: true,
          allowCrossPage: pathname !== usersPath,
        }),
      () =>
        scope
          ? toolStep('resume', 'applyPageFilters', {
              ...filterActive,
              scope,
              source: 'pending',
              allowCrossPage: true,
            })
          : toolStep('cancel', 'cancelClarification', {}),
    )
  }

  async function askScope(api: ChatApi, pathname = usersPath) {
    const task = pageMessage(
      '把启用用户放到用户管理，先确认范围，再告诉我人数',
      undefined,
      pathname,
    )
    const turn = await pageChat(api, task, () => ({ status: 'unavailable', reason: 'scope' }))
    expect(turn.requests).toMatchObject([
      {
        pathname: usersPath,
        navigation: { waitFor: 'list', inherit: false, search: active },
      },
    ])
    expect(turn.requests[0]?.navigation?.search).toEqual(active)
    expect(turn.text).not.toMatch(/\d+\s*人/)
    const clarification = clarificationFrom(turn.stream)
    expect(api.visits).toHaveLength(1)
    const history = await api.rpc('listMessages', { id: turn.conversationId })
    expect(history.statusCode).toBe(200)
    expect(history.body).not.toContain(clarification.runId)
    return (reply: string) => ({
      ...pageMessage(reply, turn.conversationId, pathname),
      pageView: task.pageView,
      clarification,
    })
  }

  it.each([
    ['U07', '所有可见用户', 'ALL', 11, usersPath],
    ['U07', '所有可见用户', 'SELF_ONLY', 1, usersPath],
    ['U08', '当前列表', 'ALL', 3, usersPath],
    ['U07', '全部我有权限看的', 'ALL', 11, '/dashboard'],
    ['U07', '全部我有权限看的', 'SELF_ONLY', 1, '/dashboard'],
    ['U08', '保留现在的范围', 'ALL', 3, '/dashboard'],
    ['U08', '保留现在的范围', 'SELF_ONLY', 1, '/dashboard'],
  ] as const)(
    '%s 范围澄清后按%s核对同一条件，权限 %s，只可接续一次',
    async (id, answer, scope, total, pathname) => {
      await setScope(scope)
      const api = await scopeChat(pathname, id === 'U07' ? 'all' : 'current')
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      // 种子中两名启用账号仅一人在研发中心。补到本部门 3 人，全部 11 人。
      const ids = Array.from({ length: 9 }, () => randomUUID())
      try {
        await insertTestUsersAsync(
          db,
          ids.map((id, index) => ({
            id,
            username: 'scope-' + id,
            name: '测试账号',
            departmentId: index < 2 ? deptRd : deptOps,
          })),
        )
        const resume = await askScope(api, pathname)
        const next = resume(answer)
        const all = id === 'U07'
        const turn = await pageChat(api, next, () =>
          filterResult(all ? active : { ...active, departmentId: deptRd }),
        )
        expect(turn.requests).toMatchObject([
          { pathname: usersPath, navigation: { waitFor: 'list', inherit: !all } },
          { pathname: usersPath, field: 'filters' },
        ])
        expect(turn.requests[0]?.navigation?.search).toEqual(
          all ? { ...active, view: 'all' } : active,
        )
        expect(turn.requests[1]?.navigation).toBeUndefined()
        expect(turn.conversationId).toBe(next.conversationId)
        expect(turn.text.match(/(\d+)\s*人/)?.[1]).toBe(String(total))
        expect(JSON.stringify(api.visits)).not.toContain(next.clarification.runId)
        expect(turn.stream.some((frame) => frame.type === 'data-clarification')).toBe(false)
        await pageChat(api, resume(answer), unexpectedPageRequest)
        expect(api.visits).toHaveLength(2)
      } finally {
        await db.delete(users).where(inArray(users.id, ids))
        await api.close()
      }
    },
  )

  it.each(['换标签', '视图变化', '旧版本', '异会话', '跨页撤权', '更换来源页'])(
    'U09/15 范围澄清后%s，旧选项不能触发动作',
    async (mode) => {
      await setScope('ALL')
      const pathname = mode === '跨页撤权' || mode === '更换来源页' ? '/dashboard' : usersPath
      const api = await scopeChat(pathname)
      try {
        const resume = await askScope(api, pathname)
        if (mode === '跨页撤权') {
          await setScope('ALL', false)
        }
        const task = resume('所有可见用户')
        if (mode === '更换来源页') {
          task.routeContext.pathname = usersPath
        }
        if (mode === '换标签') {
          task.pageView = view()
        }
        if (mode === '视图变化') {
          task.pageView.viewVersion++
        }
        if (mode === '旧版本') {
          task.clarification.version++
        }
        const headers =
          mode === '异会话'
            ? { ...api.headers, cookie: 'better-auth.session_token=ai-second-session' }
            : api.headers
        const calls = api.visits.length
        const response = await api.chat(task, headers)
        expect(response.statusCode).toBe(200)
        expectCleared(frames(response.body))
        expect(api.visits).toHaveLength(calls)
      } finally {
        await api.close()
      }
    },
  )

  function expectCleared(stream: ReturnType<typeof frames>) {
    expect(stream.map(({ type }) => type)).not.toContain('data-page-read')
    expect(stream.filter(({ type }) => String(type).startsWith('data-clarification'))).toEqual([
      { type: 'data-clarification-cleared', transient: true, data: {} },
    ])
  }

  it.each(['算了，只在这里回答', '不用放到页面了，直接告诉我人数'])(
    'U09 范围澄清后改口“%s”取消任务，旧选项不能触发动作',
    async (answer) => {
      await setScope('ALL')
      const api = await scopeChat()
      try {
        const resume = await askScope(api)
        const cancel = resume(answer)
        const turn = await pageChat(api, cancel, unexpectedPageRequest)
        expectCleared(turn.stream)
        const db = (await dbRuntime.runPromise(DbService)).adapterDb
        expect(await db.$count(aiRuns, eq(aiRuns.id, cancel.clarification.runId))).toBe(0)
        const calls = api.visits.length
        const response = await api.chat(resume('所有可见用户'))
        expect(response.statusCode).toBe(200)
        expectCleared(frames(response.body))
        expect(api.visits).toHaveLength(calls)
      } finally {
        await api.close()
      }
    },
  )

  it('U09 独立询问怎么筛选角色不取消原来的用户范围澄清', async () => {
    await setScope('ALL')
    const api = await scriptedChat(
      () => toolStep('ask', 'applyPageFilters', { ...filterActive, scope: 'clarify', count: true }),
      () => textStep('在角色管理里输入关键词', stepUsage(10, 2)),
      () =>
        toolStep('resume', 'applyPageFilters', {
          ...filterActive,
          scope: 'current',
          source: 'pending',
        }),
    )
    try {
      const resume = await askScope(api)
      const side = await pageChat(api, resume('怎么筛选角色？'), unexpectedPageRequest)
      expect(side.text).toContain('在角色管理里输入关键词')
      expect(side.stream.some(({ type }) => String(type).startsWith('data-clarification'))).toBe(
        false,
      )
      const turn = await pageChat(api, resume('当前列表'), () =>
        filterResult({ ...active, departmentId: deptRd }),
      )
      expect(turn.requests).toMatchObject([
        { pathname: usersPath, navigation: { search: active, inherit: true, waitFor: 'list' } },
        { pathname: usersPath, field: 'filters' },
      ])
      expect(turn.requests[1]?.navigation).toBeUndefined()
      expect(turn.text).toMatch(/\b1\s*人/)
      expect(api.visits).toHaveLength(3)
    } finally {
      await api.close()
    }
  })

  it('U10 清除单个状态保留其他条件，清空全部显式排除默认视图', async () => {
    await setScope('ALL')
    const api = await scriptedChat(
      () => toolStep('clear', 'applyPageFilters', { pathname: usersPath, clear: ['status'] }),
      () =>
        toolStep('all', 'applyPageFilters', {
          pathname: usersPath,
          clear: ['keyword', 'status'],
          scope: 'all',
        }),
    )
    try {
      const first = await pageChat(api, pageMessage('清除状态'), () =>
        filterResult({ keyword: '保留关键词', departmentId: deptRd }),
      )
      expect(first.requests).toMatchObject([
        { navigation: { inherit: true, clear: ['status'], waitFor: 'list' } },
      ])
      expect(first.requests[0]?.navigation?.search?.view).toBeUndefined()
      const second = await pageChat(api, pageMessage('再清除全部条件', first.conversationId), () =>
        filterResult({}),
      )
      expect(second.requests).toMatchObject([
        {
          navigation: {
            inherit: false,
            clear: ['keyword', 'status'],
            search: { view: 'all' },
            waitFor: 'list',
          },
        },
      ])
      expect(api.visits).toHaveLength(2)
    } finally {
      await api.close()
    }
  })

  it.each([false, true])(
    'U11 上轮启用角色不能由模型换成账号状态筛选，本轮补查用户 %s',
    async (extra) => {
      await setScope('ALL', true, true, ['role:read'])
      const api = await scriptedChat(
        () => toolStep('roles', 'queryRoles', active),
        () => textStep('见角色卡片', stepUsage(10, 2)),
        ...(extra ? [() => toolStep('extra', 'queryUsers', active)] : []),
        () => toolStep('users', 'applyPageFilters', { ...filterActive, source: 'previous' }),
      )
      try {
        const first = await pageChat(api, pageMessage('查询启用角色'), unexpectedPageRequest)
        const output = first.stream.find((frame) => frame.type === 'tool-output-available')
        expect(liveCard(output?.output)).toMatchObject({
          toolName: 'queryRoles',
          visibility: 'current',
        })
        const task = pageMessage('把刚才那批放到用户管理', first.conversationId)
        const turn = await pageChat(api, task, unexpectedPageRequest)
        expect(turn.text).not.toMatch(/已(?:按|筛选|应用)/)
        expect(api.visits[2]?.payload.tools?.map((tool) => tool.name)).toContain('applyPageFilters')
      } finally {
        await api.close()
      }
    },
  )

  it('拒绝提案后不展示与执行回执相反的成功声明', async () => {
    await setScope('ALL', true, true, writePermissions)
    const title = '合成拒绝测试' + randomUUID()
    const api = await scriptedChat(
      () => toolStep('draft', 'createNoticeDraft', { title, content: '测试' }),
      () => textStep('已执行，公告已保存', stepUsage(12, 3)),
    )
    try {
      const card = approvalCard(
        (await api.chat(pageMessage('创建公告草稿，标题是' + title + '，正文是测试'))).body,
      )
      const reply = await api.chat(reject(card))
      expect(receiptFrame(reply.body)).toMatchObject({
        approvalStatus: 'rejected',
        executionStatus: 'cancelled',
      })
      expect(reply.body).not.toContain('公告已保存')
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      expect(await db.$count(notices, eq(notices.title, title))).toBe(0)
    } finally {
      await api.close()
    }
  })

  it.each(['工具模型', '无工具模型', '旧客户端'])(
    'U13/M01 %s 只发成功文案却没有调用工具，虚报的筛选结果不能发出或落库',
    async (kind) => {
      await setScope('ALL')
      const api = await scriptedChat(() => textStep('已完成筛选，共 998 人', stepUsage(10, 2)))
      try {
        const turn = await pageChat(
          api,
          {
            ...pageMessage('在用户管理页面筛选启用账号并给出总数'),
            pageProtocol: kind === '旧客户端' ? undefined : 2,
            modelId: kind === '无工具模型' ? 'slow' : undefined,
          },
          unexpectedPageRequest,
        )
        expect(api.visits).toHaveLength(1)
        expect(
          Boolean(api.visits[0]?.payload.tools?.some((tool) => tool.name === 'applyPageFilters')),
        ).toBe(kind === '工具模型')
        const db = (await dbRuntime.runPromise(DbService)).adapterDb
        const messages = await db
          .select({ parts: aiMessages.parts, searchText: aiMessages.searchText })
          .from(aiMessages)
          .where(
            and(
              eq(aiMessages.conversationId, turn.conversationId),
              eq(aiMessages.role, 'assistant'),
            ),
          )
        const claim = /已完成筛选|998\s*人/
        expect.soft(turn.text).not.toMatch(claim)
        expect.soft(JSON.stringify(turn.stream)).not.toMatch(claim)
        expect(JSON.stringify(messages)).not.toMatch(claim)
        expect(turn.text).toMatch(/未|无法/)
        expect(messages).toHaveLength(1)
      } finally {
        await api.close()
      }
    },
  )

  it.each(['列表失败', '回执不可用', '计数期间条件变化'])(
    'U13 %s时不报人数，不采信模型提前宣称的成功',
    async (mode) => {
      await setScope('ALL')
      const unverified = '已完成筛选，共 998 人'
      const api = await build(
        {},
        {
          doStream: () =>
            providerStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'claim' },
              { type: 'text-delta', id: 'claim', delta: unverified },
              { type: 'text-end', id: 'claim' },
              {
                type: 'tool-call',
                toolName: 'applyPageFilters',
                toolCallId: 'apply',
                input: JSON.stringify({ ...filterActive, count: true }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: undefined },
                usage: stepUsage(10, 2),
              },
            ]),
        },
      )
      try {
        let partialStatus: number | undefined
        const turn = await pageChat(
          api,
          pageMessage('筛选启用账号，告诉我几个人'),
          async (request) => {
            if (mode === '列表失败') {
              const partial = await providePage(api, request, filterResult(active), {
                ready: 'filters',
              })
              partialStatus = partial.statusCode
              // 迟到的完整回执不能把首次失败翻转为成功。
              return filterResult(active)
            }
            if (mode === '回执不可用') {
              return { status: 'unavailable' }
            }
            return filterResult(request.navigation ? active : { ...active, departmentId: deptRd })
          },
        )
        expect(turn.requests).toHaveLength(mode === '计数期间条件变化' ? 2 : 1)
        expect(turn.requests[0]?.navigation?.waitFor).toBe('list')
        expect(turn.requests[1]?.navigation).toBeUndefined()
        expect(turn.text).not.toMatch(/\d+\s*人|已完成筛选/)
        expect(turn.text).toMatch(mode === '列表失败' ? /列表.*(?:失败|未)/ : /未|无法/)
        expect(partialStatus).toBe(mode === '列表失败' ? 204 : undefined)
        expect(turn.text).not.toMatch(
          mode === '回执不可用' ? /已(?:按|筛选|应用|打开)/ : /列表已加载/,
        )
        expect((await api.rpc('listMessages', { id: turn.conversationId })).body).not.toContain(
          unverified,
        )
        expect(api.visits).toHaveLength(1)
      } finally {
        await api.close()
      }
    },
  )

  function mixedToolStep(actions: Array<{ toolName: string; input: string }>) {
    return providerStream([
      { type: 'stream-start', warnings: [] },
      ...actions.map((action, index) => ({
        type: 'tool-call' as const,
        toolCallId: 'call-' + index,
        ...action,
      })),
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage: stepUsage(10, 2),
      },
    ])
  }

  it.each(['两次页面动作', '先写后筛选', '先筛选后写'])(
    'U14 同一步%s，整步检查前不下发动作或创建审批卡',
    async (mode) => {
      await setScope('ALL', true, true, writePermissions)
      const title = '混合调用-' + randomUUID()
      const apply = { toolName: 'applyPageFilters', input: JSON.stringify(filterActive) }
      const open = { toolName: 'openPage', input: JSON.stringify({ pathname: usersPath }) }
      const draft = {
        toolName: 'createNoticeDraft',
        input: JSON.stringify({ title, content: '测试' }),
      }
      const actions =
        mode === '两次页面动作'
          ? [open, apply]
          : mode === '先写后筛选'
            ? [draft, apply]
            : [apply, draft]
      const api = await build({}, { doStream: () => mixedToolStep(actions) })
      try {
        const turn = await pageChat(
          api,
          pageMessage('创建公告草稿，标题为' + title + '，再筛选启用用户'),
          unexpectedPageRequest,
        )
        expect(
          turn.stream.some(
            ({ type }) => type === 'data-proposal' || type === 'tool-output-available',
          ),
        ).toBe(false)
        const db = (await dbRuntime.runPromise(DbService)).adapterDb
        expect(
          await db.$count(
            aiToolExecutions,
            and(
              eq(aiToolExecutions.conversationId, turn.conversationId),
              eq(aiToolExecutions.approvalStatus, 'pending'),
            ),
          ),
        ).toBe(0)
        expect(await db.$count(notices, eq(notices.title, title))).toBe(0)
        expect(api.visits).toHaveLength(1)
        expect(api.visits[0]?.payload.tools?.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(actions.map((action) => action.toolName)),
        )
      } finally {
        await api.close()
      }
    },
  )

  it.each([
    ['未授权路径', 'openPage', { pathname: '/system/notices' }],
    ['禁止切页', 'applyPageFilters', { ...filterActive, allowCrossPage: false }],
    ['不可设置的部门', 'applyPageFilters', { pathname: usersPath, set: { departmentId: deptOps } }],
    ['同时清除和设置', 'applyPageFilters', { ...filterActive, clear: ['status'] }],
    ['未确认全部范围', 'applyPageFilters', { ...filterActive, scope: 'all' }],
    ['保留关键词', 'applyPageFilters', { ...filterActive, source: 'previous', clear: ['keyword'] }],
  ] as const)('模型强发动作仍拒绝%s', async (mode, name, input) => {
    await setScope('ALL')
    const api = await build({}, { doStream: () => toolStep('forced', name, input) })
    try {
      const task =
        mode === '禁止切页'
          ? pageMessage('不用跳转，直接在当前页筛选启用账号', undefined, '/dashboard')
          : pageMessage(
              mode === '保留关键词'
                ? '在用户管理筛选启用账号，不要清空关键词'
                : '在用户管理筛选启用账号',
            )
      const turn = await pageChat(api, task, unexpectedPageRequest)
      expect(turn.text).not.toMatch(/已(?:按|筛选|应用|打开)/)
      expect(turn.stream.some(({ type }) => type === 'tool-input-available')).toBe(false)
      expect(JSON.stringify(api.visits[0]?.payload.tools)).not.toContain('/system/notices')
    } finally {
      await api.close()
    }
  })

  it('S01/02 两种全选说法只做勾选，选中样本不完整时立即停止，不回传名单或进入停用流程', async () => {
    vi.stubEnv('AGENT_WRITES', 'enabled')
    await setScope(
      'ALL',
      true,
      true,
      ['user:write', 'ai:mutate', 'department:read', 'approval:read', 'approval:start'].filter(
        isPermission,
      ),
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const ids = Array.from({ length: 21 }, () => randomUUID())
    const before = await db.$count(proposals)
    const select = () =>
      toolStep(randomUUID(), 'selectDisabledUsers', { departmentName: '研发中心' })
    const api = await scriptedChat(
      select,
      select,
      () => toolStep('observe', 'readPageContext', { field: 'selection' }),
      () => toolStep('complete', 'readPageContext', { field: 'selection' }),
      () => textStep('已收到完整选择', stepUsage(10, 2)),
    )
    const task = (text: string) => {
      const page = pageMessage(text)
      return {
        ...page,
        selectionView: page.pageView,
        disableView: { ...page.pageView, selectionVersion: 1 },
      }
    }
    try {
      await insertTestUsersAsync(
        db,
        ids.map((id) => ({
          id,
          username: 'select-' + id,
          name: '测试账号',
          departmentId: deptRd,
          status: 'disabled',
        })),
      )
      for (const text of ['全选研发中心停用账号', '帮我全选研发中心停用账号']) {
        const response = await api.chat(task(text))
        const events = frames(response.body).filter((frame) => frame.type === 'data-user-selection')
        expect(events).toHaveLength(1)
        const selection = AiUserSelectionSchema.parse(events[0]?.data)
        expect(selection.ids.toSorted()).toEqual(ids.toSorted())
        expect(response.body).not.toMatch(/data-(?:disable-selection|proposal|page-read)/)
      }
      const check = await pageChat(api, task('已选中有几个停用账号'), () => ({
        status: 'available',
        pathname: usersPath,
        title: '用户管理',
        selectedIds: ids.slice(0, 20),
        selectedCount: ids.length,
      }))
      expect(check.requests).toMatchObject([{ field: 'selection', pathname: usersPath }])
      expect(check.requests[0]?.navigation).toBeUndefined()
      expect(api.visits).toHaveLength(3)
      expect(check.text).toContain('无法根据样本核实')
      expect(JSON.stringify(api.visits)).not.toContain(ids[0])
      // 完整的选择仍可继续核对，只有样本不足的请求提前结束。
      await pageChat(api, task('已选中有几个停用账号'), () => ({
        status: 'available',
        pathname: usersPath,
        title: '用户管理',
        selectedIds: ids.slice(0, 20),
        selectedCount: 20,
      }))
      expect(api.visits).toHaveLength(5)
      const prompt = JSON.stringify(api.visits.at(-1)?.payload.prompt)
      expect(prompt).toContain('"truncated":false')
      expect(prompt).toContain('"selectedCount":20')
      expect(prompt).toContain('"returnedCount":20')
      expect(prompt).not.toContain(ids[20])
      expect(JSON.stringify(check.stream)).not.toMatch(
        /data-(?:disable-selection|user-selection|proposal)/,
      )
      const names = api.visits.flatMap(
        ({ payload }) => payload.tools?.map((tool) => tool.name) ?? [],
      )
      expect(names).toContain('previewSelectedUsersForDisable')
      expect(names).toContain('proposeChange')
      expect(await db.$count(proposals)).toBe(before)
    } finally {
      vi.unstubAllEnvs()
      await db.delete(users).where(inArray(users.id, ids))
      await api.close()
    }
  })

  it.each(['补充', '已手工修改', '取消'])(
    'F02 公告预填追问后%s，只能交给原表单，不能直接保存',
    async (mode) => {
      await setScope('ALL', true, true, writePermissions)
      const fields = { title: '系统维护', content: '今晚停机' }
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const before = await db.$count(notices)
      const api = await scriptedChat(
        () => toolStep('ask', 'prefillPageForm', { ask: true }),
        ...(mode === '取消' ? [() => toolStep('cancel', 'cancelClarification', {})] : []),
        () => toolStep('fill', 'prefillPageForm', fields),
      )
      try {
        const page = pageMessage('帮我在公告页预填', undefined, '/system/notices')
        const formView = { ...page.pageView, draftRevision: 1 }
        const first = await pageChat(api, { ...page, formView }, unexpectedPageRequest)
        const clarification = clarificationFrom(first.stream)
        expect(first.text).not.toContain('已保存')
        expect(first.stream.some((frame) => frame.type === 'data-form-run')).toBe(false)
        const resume = (text: string) => ({
          ...page,
          ...aiRequest(text, first.conversationId),
          clarification,
          formView,
        })
        const cancel = mode === '取消' ? await api.chat(resume('改成在聊天里给我')) : undefined
        expect(cancel?.body ?? '').not.toContain('data-form-run')
        if (mode === '已手工修改') {
          formView.draftRevision++
        }
        const response = await api.chat(resume('标题是系统维护，正文是今晚停机'))
        expect(response.statusCode).toBe(200)
        const events = frames(response.body).filter((frame) => frame.type === 'data-form-run')
        expect(events).toMatchObject(
          mode === '补充'
            ? [{ transient: true, data: { ...formView, pathname: '/system/notices', fields } }]
            : [],
        )
        expect(
          api.visits.filter(({ payload }) =>
            payload.tools?.some((tool) => tool.name === 'prefillPageForm'),
          ),
        ).toHaveLength(mode === '已手工修改' ? 1 : 2)
        expect(JSON.stringify(api.visits)).not.toContain(clarification.runId)
        expect(await db.$count(notices)).toBe(before)
        expect(await writeCount(first.conversationId)).toBe(0)
      } finally {
        await api.close()
      }
    },
  )

  it('F01/03 公告标题中的暂时不可用不取消创建，明确先别创建则不发卡', async () => {
    await setScope('ALL', true, true, writePermissions)
    const fields = { title: '系统暂时不可用', content: '今晚停机' }
    const api = await build(
      {},
      {
        doStream: () =>
          api.visits.length === 1
            ? toolStep(randomUUID(), 'createNoticeDraft', fields)
            : textStep('仅展示文案', stepUsage(10, 2)),
      },
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    try {
      const text = '创建公告草稿，标题是系统暂时不可用，正文是今晚停机'
      const draft = await api.chat(pageMessage(text))
      const card = approvalCard(draft.body)
      expect(card).toMatchObject({
        args: fields,
        approvalStatus: 'pending',
        executionStatus: 'pending',
      })
      const cancel = await api.chat(pageMessage(text + '，先别创建'))
      expect(cancel.body).not.toMatch(/data-form-run|data-proposal|"approvalStatus":"pending"/)
      expect(api.visits.at(-1)?.payload.tools?.map((tool) => tool.name)).toContain(
        'createNoticeDraft',
      )
      expect(await db.$count(notices, eq(notices.title, fields.title))).toBe(0)
      expect((await api.chat(reject(card))).statusCode).toBe(200)
    } finally {
      await api.close()
    }
  })

  it.each(['先读后改', '先改后读', '两次编辑', '编辑并强发页面动作'])(
    'W02 同一步%s不生成工作台预览、回执或个人版本',
    async (mode) => {
      await setScope('ALL', false)
      const read = { toolName: 'readWorkbench', input: '{}' }
      const edit = (range: string) => ({
        toolName: 'editWorkbench',
        input: JSON.stringify({ edits: [{ op: 'range', range }] }),
      })
      const filter = { toolName: 'applyPageFilters', input: JSON.stringify(filterActive) }
      const other =
        mode === '两次编辑' ? edit('30d') : mode === '编辑并强发页面动作' ? filter : read
      const actions = mode === '先读后改' ? [read, edit('90d')] : [edit('90d'), other]
      // 先单独读取有效布局，避免因缺少编辑前置条件而误通过。
      const api = await scriptedChat(
        () => toolStep('base', 'readWorkbench', {}),
        () => mixedToolStep(actions),
      )
      try {
        await choosePreset(api)
        const turn = await pageChat(
          api,
          pageMessage('把工作台周期调整为近90天', undefined, '/dashboard'),
          unexpectedPageRequest,
        )
        expect(api.visits).toHaveLength(2)
        expect(api.visits[1]?.payload.tools?.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(['readWorkbench', 'editWorkbench']),
        )
        expect.soft(turn.stream.map(({ type }) => type)).not.toContain('data-workbench-preview')
        expect.soft(turn.stream.map(({ type }) => type)).not.toContain('data-workbench-receipt')
        const db = (await dbRuntime.runPromise(DbService)).adapterDb
        expect(
          await db.$count(
            workbenchVersions,
            eq(workbenchVersions.conversationId, turn.conversationId),
          ),
        ).toBe(0)
      } finally {
        await choosePreset(api)
        await api.close()
      }
    },
  )

  it.each(['第二张', '布局已变化', '一个', '取消删除'])(
    'W02 第二张只作用于原候选，答复场景 %s',
    async (mode) => {
      await setScope('ALL', false)
      const read = () => toolStep(randomUUID(), 'readWorkbench', {})
      const card = { type: 'Trend', props: { scope: 'personal', range: '7d', width: 'half' } }
      const api = await scriptedChat(
        read,
        () => toolStep('add', 'editWorkbench', { edits: [{ op: 'add', id: 'another', card }] }),
        read,
        () => toolStep('ask', 'editWorkbench', { ask: { id: 'another', operation: 'remove' } }),
        ...(mode === '第二张'
          ? [read, () => toolStep('pick', 'editWorkbench', { ordinal: 2 })]
          : [
              () =>
                mode === '取消删除'
                  ? toolStep('cancel', 'cancelClarification', {})
                  : textStep('请选择序号', stepUsage(10, 2)),
            ]),
      )
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      try {
        await choosePreset(api)
        const page = pageMessage('工作台新增一张趋势图', undefined, '/dashboard')
        const setup = await api.chat(page)
        expect(setup.body).toContain('data-workbench-receipt')
        const first = await pageChat(
          api,
          { ...page, ...aiRequest('删除工作台趋势图') },
          unexpectedPageRequest,
        )
        const clarification = clarificationFrom(first.stream)
        expect(first.stream.some((frame) => frame.type === 'data-workbench-receipt')).toBe(false)
        const cancelled =
          mode === '取消删除'
            ? await api.chat({
                ...page,
                ...aiRequest('取消删除', first.conversationId),
                clarification,
              })
            : undefined
        expect(cancelled?.body ?? '').not.toContain('data-workbench-receipt')
        if (mode === '布局已变化') {
          await choosePreset(api)
        }
        const reply = await api.chat({
          ...page,
          ...aiRequest(mode === '一个' ? mode : '第二张', first.conversationId),
          clarification,
        })
        expect(reply.statusCode).toBe(200)
        const versions = await db
          .select()
          .from(workbenchVersions)
          .where(eq(workbenchVersions.conversationId, first.conversationId))
        const saved = mode === '第二张'
        expect(api.visits).toHaveLength(saved ? 6 : mode === '布局已变化' ? 4 : 5)
        expect(reply.body.includes('data-workbench-preview')).toBe(saved)
        expect(versions).toHaveLength(saved ? 1 : 0)
        expect(reply.body.includes('data-workbench-receipt')).toBe(saved)
        expect(versions.map(({ definition }) => definition.elements.card5?.type)).toEqual(
          saved ? ['Trend'] : [],
        )
        expect(versions[0]?.definition.elements.another).toBeUndefined()
      } finally {
        await choosePreset(api)
        await api.close()
      }
    },
  )

  it.each(['旧端', '新端'])(
    '%s只读页面仅接受当前会话回传，筛选裁剪后仅用于本轮',
    async (client) => {
      await setScope('ALL')
      const api = await build({ AI_REDACT_FIELDS: 'keyword' })
      try {
        const text = '/tool readPageContext {"field":"filters"}'
        const task =
          client === '旧端'
            ? {
                ...aiRequest(text),
                routeContext: { pathname: usersPath },
                browserPageRead: true as const,
              }
            : pageMessage(text)
        const turn = await pageChat(api, task, async (request) => {
          expect(request.navigation).toBeUndefined()
          expect(
            (await providePage(api, request, { ...filterResult({}), pathname: '/system/params' }))
              .statusCode,
          ).toBe(403)
          expect(
            (
              await providePage(
                api,
                request,
                filterResult({ status: '另一登录会话' }),
                {},
                'better-auth.session_token=ai-admin',
              )
            ).statusCode,
          ).toBe(204)
          expect(api.visits).toHaveLength(1)
          return {
            ...filterResult({ ...active, keyword: '裁剪哨兵', extra: '未声明筛选' }),
            title: '伪造页标题',
          }
        })
        expect(turn.requests).toMatchObject([{ pathname: usersPath, field: 'filters' }])
        expect(
          (await providePage(api, turn.requests[0]!, filterResult({ status: 'disabled' })))
            .statusCode,
        ).toBe(204)
        expect(turn.stream.some(({ type }) => type === 'tool-output-available')).toBe(false)
        expect(api.visits).toHaveLength(2)
        const modelInput = JSON.stringify(api.visits[1]?.payload.prompt)
        expect(modelInput).toContain('activeFilters')
        expect(modelInput).toContain('"status":"active"')
        expect(modelInput).not.toMatch(
          /另一登录会话|裁剪哨兵|未声明筛选|伪造页标题|"status":"disabled"/,
        )
        const id = turn.conversationId
        const db = (await dbRuntime.runPromise(DbService)).adapterDb
        const [credential] = await db
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.conversationId, id))
        expect(credential).toMatchObject({
          toolName: 'readPageContext',
          requiredPermission: 'user:read',
          snapshotJson: {
            requiredReadPermissions: ['user:read'],
            modelOutput: { pathname: usersPath, field: 'filters' },
          },
        })
        expect(JSON.stringify(credential)).not.toMatch(/activeFilters|selectedIds|裁剪哨兵/)
        const [assistant] = await db
          .select()
          .from(aiMessages)
          .where(and(eq(aiMessages.conversationId, id), eq(aiMessages.role, 'assistant')))
        expect(assistant?.sourceExecutionIds).toContain(credential!.id)
        expect((await api.chat(aiRequest('普通追问', id))).statusCode).toBe(200)
        expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).not.toContain('activeFilters')
      } finally {
        await api.close()
      }
    },
  )

  it('U14 过期身份、异会话、范围不符和重复回执均不能完成或重放动作', async () => {
    await setScope('ALL')
    const api = await scriptedChat(() =>
      toolStep('apply', 'applyPageFilters', {
        ...filterActive,
        allowCrossPage: true,
        scope: 'all',
        replaceView: true,
        count: true,
      }),
    )
    try {
      const task = pageMessage(
        '打开用户管理，筛选所有可见的启用用户并给出总数',
        undefined,
        '/dashboard',
      )
      const turn = await pageChat(api, task, async (request) => {
        if (!request.navigation) {
          return filterResult(active)
        }
        const unavailable = { status: 'unavailable' as const }
        for (const key of ['activationId', 'taskId', 'conversationId', 'callId']) {
          expect(
            (await providePage(api, request, unavailable, { [key]: randomUUID() })).statusCode,
          ).toBe(204)
        }
        for (const session of ['ai-second-session', 'ai-admin']) {
          expect(
            (
              await providePage(
                api,
                request,
                unavailable,
                {},
                'better-auth.session_token=' + session,
              )
            ).statusCode,
          ).toBe(204)
        }
        for (const filters of [
          { status: 'disabled' },
          { ...active, keyword: '非预期条件' },
          { ...active, departmentId: deptRd },
        ]) {
          expect(
            (await providePage(api, request, filterResult(filters), { ready: 'filters' }))
              .statusCode,
          ).toBe(204)
        }
        expect(api.visits).toHaveLength(1)
        expect((await providePage(api, request, filterResult(active))).statusCode).toBe(204)
        return unavailable
      })
      expect(turn.requests).toMatchObject([
        {
          pathname: usersPath,
          navigation: {
            taskId: task.message.id,
            conversationId: turn.conversationId,
            callId: 'apply',
            search: { ...active, view: 'all' },
            waitFor: 'list',
          },
        },
        { pathname: usersPath, field: 'filters' },
      ])
      expect(turn.requests[1]?.navigation).toBeUndefined()
      expect(turn.text).toMatch(/\d+\s*人/)
      expect(api.visits).toHaveLength(1)
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const messages = await db
        .select()
        .from(aiMessages)
        .where(
          and(eq(aiMessages.conversationId, turn.conversationId), eq(aiMessages.role, 'assistant')),
        )
      expect(messages).toMatchObject([{ inputTokens: 10, outputTokens: 2 }])
    } finally {
      await api.close()
    }
  })

  it.each(['断流', '归档', '撤权'])('U15 跨页接续在%s后停止，不重放操作', async (mode) => {
    await setScope('ALL')
    const api = await scriptedChat(() =>
      toolStep('apply', 'applyPageFilters', {
        pathname: usersPath,
        set: { status: 'disabled' },
        scope: 'all',
        replaceView: true,
        allowCrossPage: true,
      }),
    )
    try {
      const closed = Promise.withResolvers<void>()
      api.app.server.once('connection', (socket) => socket.once('close', () => closed.resolve()))
      const task = pageMessage('打开用户管理，筛选所有可见的停用用户', undefined, '/dashboard')
      const turn = await pageChat(api, task, async (request, abort) => {
        expect(request.navigation).toMatchObject({
          taskId: task.message.id,
          search: { status: 'disabled', view: 'all' },
          waitFor: 'list',
        })
        const result = filterResult({ status: 'disabled' })
        if (mode === '归档') {
          const db = (await dbRuntime.runPromise(DbService)).adapterDb
          await db
            .update(aiConversations)
            .set({ status: 'archived' })
            .where(eq(aiConversations.id, request.navigation!.conversationId))
          return result
        }
        if (mode === '断流') {
          abort.abort()
          // inject 绕过 TCP，须等服务端收到断开通知再投递迟到回执。
          await closed.promise
        } else {
          await setScope('ALL', false)
        }
        const reply = await providePage(api, request, result)
        expect(reply.statusCode).toBe(mode === '撤权' ? 403 : 204)
        return null
      })
      expect(turn.requests).toHaveLength(1)
      expect(api.visits).toHaveLength(1)
      expect(turn.stream.some(({ type }) => type === 'data-proposal')).toBe(false)
      expect(turn.text).not.toMatch(/已(?:经)?(?:按|筛选|应用|完成|打开)/)
    } finally {
      await api.close()
      await setScope('ALL')
    }
  })

  it('M01 旧客户端即使点名打开或筛选也不提供自动导航，强发旧工具不下发指令', async () => {
    await setScope('ALL')
    const api = await build(
      {},
      { doStream: () => toolStep(randomUUID(), 'navigateToPage', { pathname: usersPath }) },
    )
    try {
      for (const text of [
        '查一下停用用户有多少',
        '我现在这个页面用了哪些筛选条件？',
        '已打开用户管理，用了哪些筛选？',
        '打开用户管理',
        '打开用户管理，筛选所有可见用户',
      ]) {
        const result = await pageChat(
          api,
          { ...aiRequest(text), browserPageRead: true },
          unexpectedPageRequest,
        )
        expect(result.stream.some(({ type }) => type === 'tool-input-available')).toBe(false)
        const names = api.visits.at(-1)?.payload.tools?.map((tool) => tool.name)
        expect(names).toContain('readPageContext')
        expect(names).toContain('queryUsers')
        expect(names).not.toContain('navigateToPage')
        expect(names).not.toContain('openPage')
        expect(names).not.toContain('applyPageFilters')
      }
    } finally {
      await api.close()
    }
  })

  it.each([
    ['U04', '打开用户管理，别筛选', usersPath, '/dashboard', '用户管理', 1],
    ['W01', '打开工作台查看最近新增用户', '/dashboard', usersPath, '概览看板', 1],
  ] as const)(
    '%s %s 只核实激活，不需要列表状态，也不修改布局',
    async (_group, prompt, pathname, source, title, modelCalls) => {
      await setScope('ALL')
      const api = await build(
        {},
        {
          doStream: () => toolStep('open', 'openPage', { pathname }),
        },
      )
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      const before = await db.$count(workbenchVersions)
      try {
        const task = pageMessage(prompt, undefined, source)
        const turn = await pageChat(api, task, () => ({
          status: 'available',
          pathname,
          title: '伪造标题',
        }))
        expect(turn.requests).toMatchObject([
          { pathname, navigation: { waitFor: 'activated', taskId: task.message.id } },
        ])
        expect(turn.requests[0]?.navigation?.search).toBeUndefined()
        expect(turn.text).toMatch(/打开|切换|进入/)
        expect(turn.text).not.toContain('伪造标题')
        expect(turn.text).toContain(title)
        expect(api.visits).toHaveLength(modelCalls)
        const names = api.visits[0]?.payload.tools?.map((tool) => tool.name) ?? []
        expect(names).toContain('openPage')
        expect(names).toContain('editWorkbench')
        expect(await db.$count(workbenchVersions)).toBe(before)
      } finally {
        await api.close()
      }
    },
  )

  it('工作台别名打开仍遵守仅回答、动作关闭和不可用回执', async () => {
    await setScope('ALL')
    const answer = () => textStep('仅回答', stepUsage(10, 2))
    const api = await scriptedChat(answer, answer, answer, () =>
      toolStep('open', 'openPage', { pathname: '/dashboard' }),
    )
    try {
      const task = () => pageMessage('请帮我去看板看看最近新增的用户')
      await pageChat(api, { ...task(), answerOnly: true }, unexpectedPageRequest)
      await pageChat(api, pageMessage('不要去工作台，只查启用用户'), unexpectedPageRequest)
      vi.stubEnv('AI_DISABLED_ACTIONS', 'openPage')
      await pageChat(api, task(), unexpectedPageRequest)
      vi.unstubAllEnvs()
      const result = await pageChat(api, task(), () => ({ status: 'unavailable' }))
      expect(result.requests).toMatchObject([
        { pathname: '/dashboard', navigation: { waitFor: 'activated' } },
      ])
      expect(result.text).toContain('未能确认')
      expect(result.text).not.toContain('已打开')
      expect(api.visits).toHaveLength(4)
    } finally {
      vi.unstubAllEnvs()
      await api.close()
    }
  })

  it('切到小窗口时仅保留经核验的文本，残缺待审批单统一隐藏', async () => {
    await setScope('ALL', true, true, ['ai:mutate', 'user:write'])
    const api = await build()
    try {
      const first = await api.chat(aiRequest('查用户'))
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      const db = await dbRuntime.runPromise(DbService)
      const now = Temporal.Instant.fromEpochMilliseconds(
        await dbRuntime.runPromise(Clock.currentTimeMillis),
      )
      const [assistant] = await db.adapterDb
        .select()
        .from(aiMessages)
        .where(and(eq(aiMessages.conversationId, id), eq(aiMessages.role, 'assistant')))
      const pending = Array.from({ length: 40 }, (_, index) => ({
        conversationId: id,
        messageId: assistant!.id,
        actorId: userMember,
        departmentId: deptRd,
        toolCallId: 'pending-' + index,
        toolName: 'setUserStatus',
        riskTier: 'write' as const,
        requiredPermission: 'user:write',
        argsJson: { id: userMember, status: 'disabled' },
        approvalStatus: 'pending' as const,
        executionStatus: 'pending' as const,
        expiresAt: now.add({ hours: 1 }),
        traceId: 'pending-approval',
      }))
      const executions = await db.adapterDb
        .insert(aiToolExecutions)
        .values(pending)
        .returning({ id: aiToolExecutions.id })
      expect(estimateAiTokens(pending)).toBeGreaterThan(1600)
      const small = await api.chat(aiRequest('切换后继续', id, 'small'))
      expect(small.statusCode).toBe(200)
      const outbound = api.visits.at(-1)?.payload
      expect(outbound?.tools).toBeUndefined()
      expect(
        outbound?.prompt.every(
          ({ role }) => role === 'system' || role === 'user' || role === 'assistant',
        ),
      ).toBe(true)
      expect(estimateAiTokens(outbound!.prompt) + 256).toBeLessThanOrEqual(1600)
      expect(JSON.stringify(outbound)).not.toContain(executions[0]!.id)
      const session = await api.rpc('getConversation', { id })
      expect(session.statusCode).toBe(200)
      const cards = session.json().json.pendingApprovals as Array<unknown>
      expect(cards).toHaveLength(executions.length)
      expect(cards.every((card) => JSON.stringify(card) === JSON.stringify(HIDDEN_HISTORY))).toBe(
        true,
      )
      expect((await api.chat(aiRequest('太长'.repeat(2000), id, 'small'))).statusCode).toBe(400)
      expect(api.visits.filter(({ id }) => id === 'small')).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it.each(['正常', '拒绝', '错误分片', '超时'] as const)(
    '流%s时只刷出一次安全宽事件',
    async (mode) => {
      await setScope('ALL')
      const marker = `private-provider-${randomUUID()}`
      const error = Object.assign(new Error(marker), { statusCode: 429 })
      const api = await build(mode === '超时' ? { AI_STREAM_TIMEOUT_MS: '500' } : {}, {
        doStream:
          mode === '拒绝'
            ? () => Promise.reject(error)
            : mode === '错误分片'
              ? () =>
                  providerStream([
                    { type: 'stream-start', warnings: [] },
                    { type: 'error', error },
                  ])
              : undefined,
      })
      try {
        const traceId = randomUUID()
        const response = await api.chat(
          aiRequest('验证安全诊断', undefined, mode === '超时' ? 'slow' : 'fast'),
          { ...api.headers, 'x-trace-id': traceId },
        )
        const matching = () => events.filter((event) => event.traceId === traceId)
        await vi.waitFor(() => expect(matching()).toHaveLength(1))
        const event = matching()[0]!
        const failed = mode === '拒绝' || mode === '错误分片'
        const aborted = mode === '超时'
        expect(event.fields).toMatchObject({
          aiFinishReason: failed ? 'error' : aborted ? 'aborted' : 'stop',
          aiStop: { steps: 1, hitMax: false, guardStop: false, aborted },
          aiContext: { estInput: expect.any(Number) },
          aiReplay: { total: 0 },
          aiDevMeta: { projVer: 'v3' },
          aiSteps: [
            aborted
              ? { outcome: 'aborted' }
              : mode === '拒绝'
                ? { outcome: 'failed', code: 'AI_PROVIDER_RATE_LIMITED' }
                : { outcome: 'completed', finish: failed ? 'error' : 'stop' },
          ],
        })
        expect(event.errorCode).toBe(
          failed ? 'AI_PROVIDER_RATE_LIMITED' : aborted ? 'AI_TIMEOUT' : undefined,
        )
        expect(event.why).toBe(failed ? '模型服务限流' : aborted ? '请求超时' : undefined)
        expect(
          JSON.stringify([
            event,
            formatDevWideEvent(event, { color: false }),
            formatProdWideEventJson(event),
            response.body,
            api.visits,
          ]),
        ).not.toContain(marker)
        const followup = await api.chat(
          aiRequest('重试', response.headers['x-ai-conversation-id'] as string, 'fast'),
        )
        expect(followup.statusCode).toBe(200)
        expect(JSON.stringify(api.visits.at(-1)?.payload.prompt)).not.toContain(marker)
        expect(matching()).toHaveLength(1)
      } finally {
        await api.close()
      }
    },
  )

  it('HTTP 请求、生成、步骤与工具共用一条无正文的追踪链', async () => {
    await setScope('ALL')
    const api = await build()
    const exporter = new InMemorySpanExporter()
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    })
    expect(trace.setGlobalTracerProvider(provider)).toBe(true)
    expect(otelContext.setGlobalContextManager(new StackContextManager().enable())).toBe(true)
    try {
      const marker = randomUUID()
      const response = await api.chat(aiRequest(`查用户 ${marker}`))
      expect(
        liveCard(
          frames(response.body).find(({ type }) => type === 'tool-output-available')?.output,
        ),
      ).toMatchObject({ toolName: 'queryUsers' })
      await provider.forceFlush()
      const spans = exporter.getFinishedSpans()
      const http = spans.find((s) => s.name === 'POST /api/ai/chat')!
      const generation = spans.find((s) => s.name === 'ai.generate')!
      const steps = spans.filter((s) => s.name === 'ai.step')
      expect(steps).toHaveLength(2)
      expect(generation.parentSpanContext).toEqual(http.spanContext())
      expect(steps.map((s) => s.parentSpanContext)).toEqual([
        generation.spanContext(),
        generation.spanContext(),
      ])
      expect(spans.find((s) => s.name === 'ai.tool')?.parentSpanContext).toEqual(
        steps[0]!.spanContext(),
      )
      for (const span of spans) {
        expect(span.spanContext().traceId).toBe(http.spanContext().traceId)
        expect(JSON.stringify([span.attributes, span.events])).not.toMatch(
          new RegExp(`${marker}|查询已完成|runtime_context|roleCodes`),
        )
      }
    } finally {
      otelContext.disable()
      trace.disable()
      await provider.shutdown()
      await api.close()
    }
  })

  it('非测试 Layer 将 Effect 和 HTTP AI 的 Span 发送至配置的 OTLP 端点', async () => {
    await setScope('ALL')
    const api = await build()
    const collector = Fastify({ logger: false })
    const received: string[] = []
    collector.addContentTypeParser(
      'application/x-protobuf',
      { parseAs: 'buffer' },
      (_req, buffer, done) => done(null, buffer),
    )
    collector.post('/v1/traces', async (req, reply) => {
      received.push(
        Buffer.isBuffer(req.body) ? req.body.toString('utf8') : JSON.stringify(req.body),
      )
      return reply.send({})
    })
    const address = await collector.listen({ host: '127.0.0.1', port: 0 })
    const runtime = ManagedRuntime.make(
      buildOtelLayer({ ...api.env, NODE_ENV: 'production', OTEL_EXPORTER_OTLP_ENDPOINT: address }),
    )
    try {
      await runtime.runPromise(Effect.void.pipe(Effect.withSpan('test.effect.export')))
      const response = await api.chat(aiRequest('查用户'))
      expect(response.statusCode).toBe(200)
      await runtime.dispose()
      const batch = received.join('')
      for (const name of [
        'test.effect.export',
        'POST /api/ai/chat',
        'ai.generate',
        'ai.step',
        'ai.tool',
      ]) {
        expect(batch).toContain(name)
      }
      expect(batch).not.toMatch(/runtime_context|查询已完成|roleCodes/)
    } finally {
      await runtime.dispose()
      await collector.close()
      await api.close()
    }
  })

  it('读工具遇到数据库故障时只向 UI 和模型返回固定错误，保留可定位的失败流水', async () => {
    await setScope('ALL')
    const marker = `private-query-${randomUUID()}`
    const api = await build(
      {},
      {
        beforeQuery: (query) =>
          userPageSql.test(query) ? Effect.die(new Error(marker)) : Effect.void,
      },
    )
    try {
      const response = await api.chat(aiRequest('查用户'))
      const error = {
        code: 'UNAVAILABLE',
        message: '服务暂时不可用，请稍后重试',
        retryable: false,
      }
      expect(frames(response.body)).toContainEqual(
        expect.objectContaining({
          type: 'tool-output-available',
          output: { kind: 'recoverable_error', error },
        }),
      )
      const result = api.visits[1]?.payload.prompt.at(-1)
      expect(result).toMatchObject({
        role: 'tool',
        content: [{ output: { type: 'json', value: { ok: false, ...error } } }],
      })
      const db = await dbRuntime.runPromise(DbService)
      const [row] = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(
          eq(aiToolExecutions.conversationId, response.headers['x-ai-conversation-id'] as string),
        )
      expect(row).toMatchObject({
        executionStatus: 'failed',
        errorCode: 'UNAVAILABLE',
        argsJson: {},
      })
      const event = events.find((e) => e.traceId === response.headers['x-trace-id'])!
      expect(event).toMatchObject({ fields: { aiSteps: [{ errs: 1 }, { errs: 0 }] } })
      expect(
        JSON.stringify([
          row,
          event,
          formatDevWideEvent(event, { color: false }),
          api.visits,
          response.body,
        ]),
      ).not.toContain(marker)
    } finally {
      await api.close()
    }
  })

  it('真实客户端取消后落库 aborted，同时限制两个活跃连接', async () => {
    await setScope('ALL')
    const controllers = [new AbortController(), new AbortController()]
    const signals: AbortSignal[] = []
    const api = await build(
      {},
      {
        // 两条流保持打开，避免慢机器上模拟模型先于客户端取消而自然结束。
        doStream: (_id, call) => {
          if (signals.length === controllers.length) {
            return textStep('继续', stepUsage(10, 2))
          }
          signals.push(call.abortSignal!)
          return Promise.resolve({
            stream: new ReadableStream<ProviderChunk>({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] })
                controller.enqueue({ type: 'text-start', id: 'answer' })
                controller.enqueue({ type: 'text-delta', id: 'answer', delta: '等待取消' })
              },
            }),
          })
        },
      },
    )
    try {
      const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
      const responses = await Promise.all(
        controllers.map((controller) =>
          fetch(address + '/api/ai/chat', {
            method: 'POST',
            headers: { ...api.headers, 'content-type': 'application/json' },
            body: JSON.stringify(aiRequest('/abort 断流')),
            signal: controller.signal,
          }),
        ),
      )
      expect(responses.map((response) => response.status)).toEqual([200, 200])
      await vi.waitFor(() => expect(signals).toHaveLength(controllers.length))
      const ids = responses.map((response) => response.headers.get('X-Ai-Conversation-Id')!)
      const excess = await api.chat(aiRequest('第三条流'))
      expect(excess.statusCode).toBe(429)
      expect(excess.json()).toMatchObject({ code: 'RATE_LIMITED' })
      for (const controller of controllers) {
        controller.abort()
      }
      await vi.waitFor(() => expect(signals.every((signal) => signal.aborted)).toBe(true))
      const db = await dbRuntime.runPromise(DbService)
      await vi.waitFor(async () => {
        const rows = await db.adapterDb
          .select()
          .from(aiMessages)
          .where(and(eq(aiMessages.conversationId, ids[0]!), eq(aiMessages.role, 'assistant')))
        expect(rows[0]).toMatchObject({ finishReason: 'aborted', modelId: 'fast' })
      })
      for (const response of responses) {
        const traceId = response.headers.get('x-trace-id')
        await vi.waitFor(() => {
          const matching = events.filter((event) => event.traceId === traceId)
          expect(matching).toHaveLength(1)
          expect(matching[0]?.fields).toMatchObject({
            clientAborted: true,
            aiFinishReason: 'aborted',
            aiStop: { steps: 1, aborted: true },
            aiSteps: [{ outcome: 'aborted' }],
          })
        })
      }
      expect((await api.chat(aiRequest('释放连接后继续'))).statusCode).toBe(200)
    } finally {
      for (const controller of controllers) {
        controller.abort()
      }
      await api.close()
    }
  })

  it.each(['客户端取消', '停机取消普通发送', '停机取消审批续写'])(
    '%s后保存终态并按估算结算一次',
    async (mode) => {
      await setScope('ALL', true, true, writePermissions)
      const marker = '中断估算哨兵'
      const title = '停机续写-' + randomUUID()
      let providerSignal: AbortSignal | undefined
      const api = await build(
        { AI_DAILY_TOKEN_BUDGET: '36000' },
        {
          // 只发一段正文后挂住流，确保取消时该步始终不会回调 onStepEnd。
          doStream: (_id, call) => {
            providerSignal = call.abortSignal
            return Promise.resolve({
              stream: new ReadableStream<ProviderChunk>({
                start(controller) {
                  controller.enqueue({ type: 'stream-start', warnings: [] })
                  controller.enqueue({ type: 'text-start', id: 'answer' })
                  controller.enqueue({ type: 'text-delta', id: 'answer', delta: marker })
                },
              }),
            })
          },
        },
      )
      const peer = mode === '停机取消审批续写' ? await build() : undefined
      const controller = new AbortController()
      try {
        const card = peer && approvalCard((await peer.chat(noticeProposal(title))).body)
        using quota = vi.spyOn((await api.runtime.runPromise(RedisService)).rawClient!, 'eval')
        const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
        const response = await fetch(address + '/api/ai/chat', {
          method: 'POST',
          headers: { ...api.headers, 'content-type': 'application/json', connection: 'close' },
          body: JSON.stringify(card ? approve(card) : aiRequest('中断计费')),
          signal: controller.signal,
        })
        expect(response.status).toBe(200)
        const traceId = response.headers.get('x-trace-id')!
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
        let received = ''
        const readUntil = async (text?: string) => {
          while (!text || !received.includes(text)) {
            const chunk = await reader.read()
            if (chunk.done) {
              break
            }
            received += chunk.value
          }
        }
        await readUntil(marker)
        expect(received).toContain(marker)
        expect(providerSignal?.aborted).toBe(false)
        const clientAborted = mode === '客户端取消'
        let closing: Promise<void> | undefined
        if (clientAborted) {
          controller.abort()
        } else {
          await api.runtime.runPromise(api.shutdown.beginShutdown('SIGTERM'))
          closing = api.app.close()
        }
        await vi.waitFor(() => expect(providerSignal?.aborted).toBe(true))
        if (closing) {
          await Promise.all([closing, readUntil()])
        }
        const db = await dbRuntime.runPromise(DbService)
        await vi.waitFor(async () => {
          const rows = await db.adapterDb
            .select()
            .from(aiMessages)
            .where(and(eq(aiMessages.traceId, traceId), eq(aiMessages.role, 'assistant')))
          expect(rows).toMatchObject([{ finishReason: 'aborted', searchText: marker }])
          expect(rows[0]?.inputTokens ?? 0).toBeGreaterThan(0)
          expect(rows[0]?.outputTokens ?? 0).toBeGreaterThan(0)
          expect(events.filter((event) => event.traceId === traceId)).toHaveLength(1)
        })
        const scripts = quota.mock.calls.map(([script]) => script)
        expect(scripts.filter((script) => script === AI_QUOTA_SCRIPTS.SETTLE_STEP)).toHaveLength(1)
        expect(scripts.filter((script) => script === AI_QUOTA_SCRIPTS.RELEASE_STREAM)).toHaveLength(
          1,
        )
        const event = events.find((event) => event.traceId === traceId)
        expect(event?.fields.clientAborted).toBe(clientAborted ? true : undefined)
        expect(event?.errorCode).toBe(clientAborted ? 'AI_ABORTED' : 'AI_SHUTDOWN')
        expect(received.includes('"type":"finish"')).toBe(!clientAborted)
        if (!peer || !card) {
          return
        }
        expect(receiptFrame(received)).toMatchObject({ executionStatus: 'succeeded' })
        const replay = await peer.chat(approve(card))
        expect(receiptFrame(replay.body)).toEqual(receiptFrame(received))
        expect(
          await db.adapterDb.select().from(notices).where(eq(notices.title, title)),
        ).toHaveLength(1)
      } finally {
        controller.abort()
        await api.close()
        await peer?.close()
      }
    },
  )

  it('停机中断在途读工具，等待取消流水和助手终态写入后再结束响应', async () => {
    await setScope('ALL')
    const release = Promise.withResolvers<void>()
    let toolSignal: AbortSignal | undefined
    let saving = false
    const api = await build(
      {},
      {
        beforeQuery: (query) => {
          if (userPageSql.test(query)) {
            return Effect.promise((signal) => {
              toolSignal = signal
              return release.promise
            })
          }
          if (query.startsWith('update "ai_messages"')) {
            return Effect.promise(() => {
              saving = true
              return release.promise
            })
          }
          return Effect.void
        },
      },
    )
    try {
      const received = vi.fn<() => void>()
      const response = api.chat(aiRequest('查用户')).then((result) => {
        received()
        return result
      })
      await vi.waitFor(() => expect(toolSignal?.aborted).toBe(false))
      await api.runtime.runPromise(api.shutdown.beginShutdown('SIGTERM'))
      await vi.waitFor(() => expect(saving).toBe(true))
      expect(toolSignal?.aborted).toBe(true)
      expect(received).not.toHaveBeenCalled()
      release.resolve()
      const result = await response
      expect(result.statusCode).toBe(200)
      const id = result.headers['x-ai-conversation-id'] as string
      const db = (await dbRuntime.runPromise(DbService)).adapterDb
      expect(
        await db.select().from(aiToolExecutions).where(eq(aiToolExecutions.conversationId, id)),
      ).toMatchObject([{ toolName: 'queryUsers', executionStatus: 'cancelled', errorCode: null }])
      expect(
        await db
          .select()
          .from(aiMessages)
          .where(and(eq(aiMessages.conversationId, id), eq(aiMessages.role, 'assistant'))),
      ).toMatchObject([{ finishReason: 'aborted' }])
      expect(api.visits).toHaveLength(1)
    } finally {
      release.resolve()
      await api.close()
    }
  })

  it('按实际 Token 结算日额度，拒绝达到配额后的下一轮', async () => {
    await setScope('ALL')
    const historyQueries: string[] = []
    let callStep = 0
    const api = await build(
      { AI_DAILY_TOKEN_BUDGET: '19500' },
      {
        doStream: (_id, call) => {
          callStep += 1
          const invoke =
            callStep === 1 &&
            call.tools?.some((t) => t.type === 'function' && t.name === 'queryUsers')
          const usage = stepUsage(6000, 100)
          return invoke ? toolStep('budget-tool', 'queryUsers', {}, usage) : textStep('完成', usage)
        },
        beforeQuery: (sql) =>
          Effect.sync(() => {
            if (sql.includes('from "ai_messages"') || sql.includes('from "ai_tool_executions"')) {
              historyQueries.push(sql)
            }
          }),
      },
    )
    try {
      const first = await api.chat(aiRequest('查用户'))
      expect(first.statusCode).toBe(200)
      expect(api.visits[0]?.payload.maxOutputTokens).toBe(256)
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      historyQueries.length = 0
      const next = await api.chat(aiRequest('达到预算后再试', id))
      expect(next.statusCode).toBe(429)
      expect(next.json()).toMatchObject({ code: 'RATE_LIMITED' })
      expect(api.visits).toHaveLength(2)
      expect(historyQueries).toEqual([])
      await vi.waitFor(() =>
        expect(events.findLast((event) => event.fields.aiUsage)?.fields).toMatchObject({
          aiUsage: { input: 12000, output: 200, cacheRead: null },
        }),
      )
    } finally {
      await api.close()
    }
  })

  it('缺失供应商 usage 时保守保留步预留并标记 estimated，步前检查阻断超额续步', async () => {
    await setScope('ALL')
    let stepCalls = 0
    const api = await build(
      { AI_DAILY_TOKEN_BUDGET: '15000' },
      {
        doStream: (_id, call) => {
          stepCalls += 1
          const invoke =
            stepCalls === 1 &&
            call.tools?.some((t) => t.type === 'function' && t.name === 'queryUsers')
          const usage = stepUsage(undefined, undefined)
          return invoke
            ? toolStep('missing-usage-tool', 'queryUsers', {}, usage)
            : textStep('完成', usage)
        },
      },
    )
    try {
      const response = await api.chat(aiRequest('查用户'))
      expect(response.statusCode).toBe(200)
      // 首步缺失用量，按预留值结算后下一步将超出日预算，必须在调用模型前拦截。
      expect(api.visits).toHaveLength(1)
      expect(frames(response.body)).toContainEqual(expect.objectContaining({ type: 'error' }))
      const id = sessionFrame.parse(frames(response.body)[0]).data.conversationId
      const db = await dbRuntime.runPromise(DbService)
      const [assistant] = await db.adapterDb
        .select()
        .from(aiMessages)
        .where(and(eq(aiMessages.conversationId, id), eq(aiMessages.role, 'assistant')))
      expect(assistant?.inputTokens ?? 0).toBeGreaterThan(0)
      expect(assistant?.outputTokens ?? 0).toBe(256)
      await vi.waitFor(() => {
        const event = events.findLast((item) => item.fields.aiUsage)
        expect(event?.fields).toMatchObject({
          aiUsage: { estimated: true },
          aiSteps: [
            expect.objectContaining({ outcome: 'completed', in: null, out: null, estimated: true }),
            expect.objectContaining({ outcome: 'failed', stage: 'prepare', code: 'RATE_LIMITED' }),
          ],
        })
      })
      const redis = await api.runtime.runPromise(RedisService)
      const now = await api.runtime.runPromise(Clock.currentTimeMillis)
      const day = Temporal.Instant.fromEpochMilliseconds(now).toString().slice(0, 10)
      const settled = Number(
        await api.runtime.runPromise(redis.get(`ai:quota:${userMember}:${day}`)),
      )
      expect(settled).toBe((assistant?.inputTokens ?? 0) + (assistant?.outputTokens ?? 0))
    } finally {
      await api.close()
    }
  })

  it('单会话撤销实时停流并保住同账号其他会话，步骤前 DB 复核失效会话', async () => {
    await setScope('ALL')
    const marker = '单会话实时停流哨兵'
    const api = await build(
      {},
      {
        doStream: (_id, call) => {
          const text = JSON.stringify(call.prompt)
          if (text.includes('挂起流')) {
            return Promise.resolve({
              stream: new ReadableStream<ProviderChunk>({
                start(controller) {
                  controller.enqueue({ type: 'stream-start', warnings: [] })
                  controller.enqueue({ type: 'text-start', id: 'answer' })
                  controller.enqueue({ type: 'text-delta', id: 'answer', delta: marker })
                },
              }),
            })
          }
          return textStep('另一会话仍可用', stepUsage(10, 5))
        },
      },
    )
    const db = await dbRuntime.runPromise(DbService)
    try {
      const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
      const response = await fetch(address + '/api/ai/chat', {
        method: 'POST',
        headers: { ...api.headers, 'content-type': 'application/json' },
        body: JSON.stringify(aiRequest('挂起流')),
      })
      expect(response.status).toBe(200)
      const convId = response.headers.get('X-Ai-Conversation-Id')!
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      let received = ''
      while (!received.includes(marker)) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        received += chunk.value
      }
      expect(received).toContain(marker)

      // 撤销单条会话：从 SessionStore 移除并广播 disconnectSession，不触及同用户的 memberOtherSessionId
      await api.runtime.runPromise(
        api.sessionStore.revokeSessionById(api.memberSessionId, userMember),
      )
      await api.runtime.runPromise(api.sseHub.disconnectSession(api.memberSessionId))
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) {
          break
        }
        received += chunk.value
      }
      expect(received).toContain('"type":"abort"')
      await vi.waitFor(async () => {
        const rows = await db.adapterDb
          .select()
          .from(aiMessages)
          .where(and(eq(aiMessages.conversationId, convId), eq(aiMessages.role, 'assistant')))
        expect(rows[0]).toMatchObject({ finishReason: 'aborted' })
      })

      // 被撤销会话无法再发起新请求，但同用户的另一未撤销会话仍可正常对话
      expect((await api.chat(aiRequest('已撤销会话'))).statusCode).toBe(401)
      const otherResponse = await api.chat(aiRequest('其他会话正常', undefined, 'small'), {
        ...api.headers,
        cookie: 'better-auth.session_token=ai-second-session',
      })
      expect(otherResponse.statusCode).toBe(200)
      expect(otherResponse.body).toContain('另一会话仍可用')
    } finally {
      await api.close()
    }
  })

  it('工具前与模型下一步前会话失效时立即拒绝继续', async () => {
    await setScope('ALL')
    const db = await dbRuntime.runPromise(DbService)
    for (const boundary of ['beforeTool', 'beforeStep'] as const) {
      let revoked = false
      const api = await build(
        {},
        {
          beforeTool: async () => {
            if (boundary === 'beforeTool' && !revoked) {
              revoked = true
              await api.runtime.runPromise(
                api.sessionStore.revokeSessionById(api.memberSessionId, userMember),
              )
            }
          },
          beforeStep: async (step) => {
            if (boundary === 'beforeStep' && step === 1 && !revoked) {
              revoked = true
              await api.runtime.runPromise(
                api.sessionStore.revokeSessionById(api.memberSessionId, userMember),
              )
            }
          },
        },
      )
      try {
        const response = await api.chat(aiRequest('查用户'))
        expect(response.statusCode).toBe(200)
        expect(api.visits).toHaveLength(1)
        expect(frames(response.body)).toContainEqual(expect.objectContaining({ type: 'error' }))
        const convId = sessionFrame.parse(frames(response.body)[0]).data.conversationId
        const tools = await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.conversationId, convId))
        expect(tools).toMatchObject([
          { executionStatus: boundary === 'beforeTool' ? 'failed' : 'succeeded' },
        ])
      } finally {
        await api.close()
      }
    }
  })

  it('HTTP 审计消息列表对欠权审计员隐藏派生正文、推理与 searchText', async () => {
    await setScope('ALL')
    const db = await dbRuntime.runPromise(DbService)
    await db.adapterDb
      .update(users)
      .set({ name: nonVisibleUser })
      .where(eq(users.id, userSuperAdmin))
    const api = await build({ AI_REDACT_FIELDS: 'pageSecret' })
    try {
      const response = await api.chat(aiRequest('查用户', undefined, 'reasoning'))
      expect(response.statusCode).toBe(200)
      const convId = sessionFrame.parse(frames(response.body)[0]).data.conversationId
      const [assistant] = await db.adapterDb
        .select()
        .from(aiMessages)
        .where(and(eq(aiMessages.conversationId, convId), eq(aiMessages.role, 'assistant')))
      expect(assistant?.searchText).toContain(nonVisibleUser)

      // 审计员在同部门拥有 ai:audit:read，但没有 user:read 来源读权
      await db.adapterDb
        .insert(roleDepartments)
        .values({ roleId: roleMember, departmentId: deptRd })
      await db.adapterDb
        .update(roles)
        .set({ dataScope: 'CUSTOM', permissions: ['ai:audit:read'] })
        .where(eq(roles.id, roleMember))
      const auditRes = await api.rpc('listAuditMessages', { id: convId })
      expect(auditRes.statusCode).toBe(200)
      expect(auditRes.json().json.items[0]).toMatchObject({
        id: assistant!.id,
        visibility: 'hidden',
        notice: '历史业务数据已隐藏',
      })
      expect(auditRes.body).not.toContain(nonVisibleUser)
      expect(auditRes.body).not.toContain('核对查询条件和可用工具')
    } finally {
      await db.adapterDb.update(users).set({ name: '系统超管' }).where(eq(users.id, userSuperAdmin))
      await setScope('ALL')
      await api.close()
    }
  })
  it('回放只读快照，不重跑用户分页 SQL；超时中断快照装载并归还槽位', async () => {
    await setScope('ALL')
    let entered = false
    let reads = 0
    const countListQuery = (query: string) => {
      if (userPageSql.test(query)) {
        reads++
      }
    }
    const seedApi = await build(
      {},
      { beforeQuery: (query) => Effect.sync(() => countListQuery(query)) },
    )
    const api = await build(
      { AI_STREAM_TIMEOUT_MS: '500' },
      {
        beforeQuery: (sql) => {
          if (sql.includes('from "ai_tool_executions"')) {
            return Effect.sync(() => {
              entered = true
            }).pipe(Effect.andThen(Effect.sleep('2 seconds')))
          }
          countListQuery(sql)
          return Effect.void
        },
      },
    )
    try {
      const first = await seedApi.chat(aiRequest('查用户'))
      const id = sessionFrame.parse(frames(first.body)[0]).data.conversationId
      expect(seedApi.visits).toHaveLength(2)
      expect(reads).toBe(1)
      reads = 0
      const replay = await seedApi.chat(aiRequest('概括上一轮', id))
      expect(replay.statusCode).toBe(200)
      expect(JSON.stringify(seedApi.visits.at(-1)?.payload.prompt)).toContain(userSuperAdmin)
      expect(reads).toBe(0)
      const timedOut = await api.chat(aiRequest('继续之前的查询', id))
      expect(entered).toBe(true)
      expect(timedOut.statusCode).toBe(500)
      expect(reads).toBe(0)
      expect(api.visits).toHaveLength(0)
      const slots = await api.runtime.runPromise(
        Effect.gen(function* () {
          const first = yield* acquireAiStream(userMember, 1_000, 0)
          const second = yield* Effect.exit(acquireAiStream(userMember, 1_000, 0))
          yield* first.release()
          if (Exit.isSuccess(second)) {
            yield* second.value.release()
          }
          return second
        }),
      )
      expect(Exit.isSuccess(slots)).toBe(true)
    } finally {
      await api.close()
      await seedApi.close()
    }
  })

  const writePermissions: Permission[] = [
    'ai:mutate',
    'ai:audit:read',
    'audit:read',
    'notice:read',
    'notice:write',
    'user:write',
    'dict:read',
    'dict:write',
    'param:read',
    'param:write',
    'export:read',
    'export:create',
  ]

  it('模型选择预填后只交给页面，不生成写卡', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build(
      {},
      {
        doStream: async () =>
          toolStep(randomUUID(), 'prefillPageForm', { title: '例会', content: '周一' }),
      },
    )
    try {
      const response = await api.chat({
        ...aiRequest('填 例会公告，内容是周一，我保存后请核对'),
        routeContext: { pathname: '/system/notices' },
        formView: { ...view(), draftRevision: 1 },
      })
      expect(api.visits[0]?.payload.tools?.map((t) => t.name)).toContain('prefillPageForm')
      expect(response.body).toContain('data-form-run')
    } finally {
      await api.close()
    }
  })

  it('公告预填只交接原视图，修改后人工保存一次，刷新查回执且撤权禁止重放', async () => {
    await setScope('ALL', true, true, ['notice:read', 'notice:write'])
    const fields = { title: '测试公告' + randomUUID(), content: '本周例会' }
    const api = await build(
      {},
      { doStream: async () => toolStep(randomUUID(), 'prefillPageForm', fields) },
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    try {
      const formView = { ...view(), draftRevision: 1 }
      const response = await api.chat({
        ...aiRequest('把公告先填好给我看'),
        routeContext: { pathname: '/system/notices' },
        formView,
      })
      const event = frames(response.body).find((f) => f.type === 'data-form-run')
      expect(event).toMatchObject({ transient: true, data: { ...formView, fields } })
      expect(api.visits).toHaveLength(1)
      expect(api.visits[0]?.payload.tools?.map((t) => t.name)).toContain('prefillPageForm')
      expect(await db.$count(notices, eq(notices.title, fields.title))).toBe(0)
      const { fields: _, expiresAt: __, ...pointer } = AiFormRunSchema.parse(event?.data)
      const resume = { ...pointer, receipt: { type: 'resume' } }
      const finish = (data: unknown) => api.rpc('finishFormRun', data)
      expect((await finish(resume)).json().json).toEqual({ result: 'waiting' })
      expect((await finish({ ...resume, draftRevision: 2 })).statusCode).toBe(409)
      expect(
        (
          await api.rpc('finishFormRun', resume, {
            ...api.headers,
            cookie: 'better-auth.session_token=ai-second-session',
          })
        ).statusCode,
      ).toBe(409)
      const values = { ...fields, content: '改为下周例会' }
      const saved = await api.app.inject({
        method: 'POST',
        url: '/api/rpc/admin/notices/create',
        headers: api.headers,
        payload: { json: { ...values, publishNow: false } },
      })
      expect(saved.json().json).toMatchObject({ ...values, status: 'draft' })
      const { id, updatedAt } = saved.json().json
      const receipt = { ...pointer, receipt: { type: 'saved', id, updatedAt, values } }
      for (const data of [receipt, receipt, resume]) {
        expect((await finish(data)).json().json).toEqual({ result: 'verified' })
      }
      expect((await finish({ ...pointer, receipt: { type: 'cancelled' } })).statusCode).toBe(409)
      expect(await db.$count(notices, eq(notices.title, fields.title))).toBe(1)
      await setScope('ALL', true, true, ['notice:read'])
      expect((await finish(resume)).statusCode).toBe(403)
    } finally {
      await api.close()
    }
  })

  it('旧端显式只读时模型强发创建请求也不能生成写卡', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build(
      {},
      {
        doStream: async () =>
          toolStep(randomUUID(), 'createNoticeDraft', { title: '不得创建', content: '检查' }),
      },
    )
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const before = await db.$count(aiToolExecutions, eq(aiToolExecutions.approvalStatus, 'pending'))
    try {
      for (const text of ['请拟一条系统公告', '请不要创建公告草稿', '请创建公告草稿，先填给我看']) {
        await api.chat({
          ...aiRequest(text),
          answerOnly: true,
          routeContext: { pathname: '/system/notices' },
          formView: { ...view(), draftRevision: 0 },
        })
        expect(api.visits.at(-1)?.payload.tools?.map((t) => t.name) ?? []).not.toContain(
          'createNoticeDraft',
        )
      }
      expect(
        await db.$count(aiToolExecutions, eq(aiToolExecutions.approvalStatus, 'pending')),
      ).toBe(before)
    } finally {
      await api.close()
    }
  })
  const toolMessage = (name: string, args: Record<string, unknown>) =>
    aiRequest(`/tool ${name} ${JSON.stringify(args)}`)
  const noticeProposal = (title: string) =>
    toolMessage('createNoticeDraft', { title, content: '等待人工审核的公告内容' })

  const approvalCard = (body: string) => {
    const output = frames(body).find(({ type }) => type === 'tool-output-available')?.output
    if (output === undefined) {
      throw new Error(`缺少工具输出事件：${body}`)
    }
    const card = liveCard(output)
    if (card.visibility !== 'current' || !card.conversationId) {
      throw new Error('缺少待审批卡片')
    }
    return { ...card, conversationId: card.conversationId }
  }
  const receiptFrame = (body: string) =>
    frames(body).find(({ type }) => type === 'data-execution')?.data
  const approve = (
    { conversationId, executionId }: ReturnType<typeof approvalCard>,
    modelId = 'small',
  ) => ({ trigger: 'approve-tool' as const, conversationId, executionId, modelId })
  const reject = (card: ReturnType<typeof approvalCard>) => ({
    ...approve(card),
    trigger: 'reject-tool' as const,
  })

  it.each([
    { name: 'getUserDetail', first: { id: '无效-uuid' }, code: 'INVALID_INPUT' },
    { name: 'getUserDetail', first: '{"id":private-invalid-json', code: 'INVALID_INPUT' },
    { name: 'queryUsers', first: { departmentName: '共同部门哨兵' }, code: 'AMBIGUOUS_MATCH' },
    {
      name: 'updateSystemParam',
      first: { key: 'sys.login_max_failures', value: '3' },
      code: 'IMMUTABLE_RESOURCE',
    },
  ])('$name 在下一次真实 provider 调用中按受控错误自纠', async ({ name, first, code }) => {
    await setScope('ALL', true, true, writePermissions)
    const db = await dbRuntime.runPromise(DbService)
    const ids = [deptRd, SEED_IDS.deptHq]
    const original = await db.adapterDb
      .select()
      .from(departments)
      .where(inArray(departments.id, ids))
    const received: unknown[] = []
    const api = await build(
      { AI_MAX_STEPS: '2' },
      {
        doStream: (_id, call) => {
          const last = call.prompt.at(-1)
          if (last?.role !== 'tool') {
            return toolStep('first', name, first)
          }
          const result = last.content.find((p) => p.type === 'tool-result')
          const error =
            result?.type === 'tool-result' && result.output.type === 'json'
              ? z
                  .object({
                    code: z.string(),
                    candidates: z.array(z.object({ id: z.uuid() })).optional(),
                  })
                  .parse(result.output.value)
              : undefined
          received.push(result)
          if (error?.code === 'AMBIGUOUS_MATCH') {
            return toolStep('second', name, { departmentId: error.candidates?.[0]?.id })
          }
          if (error?.code === 'INVALID_INPUT') {
            return toolStep('second', name, { id: userMember })
          }
          if (error?.code === 'IMMUTABLE_RESOURCE') {
            return toolStep('second', name, { key: 'sys.site_name', value: '示例站点' })
          }
          throw new Error('未收到可操作的工具错误')
        },
      },
    )
    try {
      if (code === 'AMBIGUOUS_MATCH') {
        await db.adapterDb
          .update(departments)
          .set({ name: '共同部门哨兵' })
          .where(inArray(departments.id, ids))
      }
      const response = await api.chat(aiRequest('执行并核对目标'))
      expect(api.visits).toHaveLength(2)
      expect(received).toMatchObject([
        {
          output: {
            type: 'json',
            value: { ok: false, code, hint: expect.any(String), retryable: true },
          },
        },
      ])
      const outputs = frames(response.body)
        .filter(({ type }) => type === 'tool-output-available')
        .map((frame) => frame.output)
      expect(outputs).toMatchObject([
        { kind: 'recoverable_error', error: { code } },
        { kind: 'card', card: { toolName: name } },
      ])
      const rows = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(
          eq(aiToolExecutions.conversationId, response.headers['x-ai-conversation-id'] as string),
        )
      const failed = rows.find((row) => row.executionStatus === 'failed')
      expect(failed?.errorCode).toBe(code)
      expect(failed?.argsJson).toEqual(
        code === 'AMBIGUOUS_MATCH' ? { toolVersion: 3, input: {} } : {},
      )
      const event = events.find((e) => e.traceId === response.headers['x-trace-id'])
      expect(event?.fields).toMatchObject({
        aiStop: { steps: 2, guardStop: name === 'updateSystemParam' },
        aiSteps: [{ errs: 1 }, { errs: 0 }],
      })
    } finally {
      if (code === 'AMBIGUOUS_MATCH') {
        for (const row of original) {
          await db.adapterDb
            .update(departments)
            .set({ name: row.name })
            .where(eq(departments.id, row.id))
        }
      }
      await api.close()
    }
  })

  it('语义查询只匹配可见目录，按角色过滤，按全部所需权限公布统计指标', async () => {
    await setScope('DEPT_ONLY')
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    const ids = [deptRd, SEED_IDS.deptHq]
    const original = await db.adapterDb
      .select()
      .from(departments)
      .where(inArray(departments.id, ids))
    const result = async (input: object) => {
      const response = await api.chat(aiRequest(`/tool queryUsers ${JSON.stringify(input)}`))
      const card = liveCard(
        frames(response.body).find((f) => f.type === 'tool-output-available')?.output,
      )
      return card.visibility === 'current' ? card.result : undefined
    }
    try {
      await db.adapterDb
        .update(departments)
        .set({ name: '同名部门' })
        .where(inArray(departments.id, ids))
      expect(await result({ departmentName: '同名部门' })).toMatchObject({
        pagination: { total: 1 },
      })
      const single = api.visits[0]?.payload.tools?.find((t) => t.name === 'queryUsers')
      expect(JSON.stringify(single)).not.toMatch(/roleName|roleCode/)
      await setScope('DEPT_ONLY', true, true, ['role:read'])
      expect(await result({ departmentName: '同名部门', roleCode: 'member' })).toMatchObject({
        items: [{ id: userMember }],
        pagination: { total: 1 },
      })
      expect(await result({ roleName: '普通成员' })).toMatchObject({ items: [{ id: userMember }] })
      const empty = { items: [], pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } }
      expect(await result({ departmentName: 'HQ' })).toEqual(empty)
      expect(await result({ departmentName: '不存在的部门' })).toEqual(empty)
      expect(await result({ excludeDepartmentName: 'HQ' })).toEqual(empty)
      expect(await result({ excludeDepartmentName: '不存在的部门' })).toEqual(empty)
      expect(await result({ excludeDepartmentName: '同名部门' })).toEqual(empty)
      // 即使没有展示角色绑定，按角色筛选的空结果也需要附加读权才能回放。
      const filtered = await api.chat(toolMessage('queryUsers', { roleCode: '不存在的角色' }))
      const id = sessionFrame.parse(frames(filtered.body)[0]).data.conversationId
      const replay = async () =>
        (await api.rpc('listMessages', { id, limit: 1 })).json().json.items[0]
      expect(await replay()).toMatchObject({
        toolCards: [{ visibility: 'current', result: empty }],
      })
      const metric = api.visits[0]?.payload.tools?.find((t) => t.name === 'queryOrgMetrics')
      expect(metric).toMatchObject({
        inputSchema: { properties: { metric: { enum: ['users_by_status'] } } },
      })
      await setScope('ALL', true, true, ['department:read'])
      expect(await replay()).toMatchObject({ toolCards: [{ visibility: 'hidden' }] })
      const response = await api.chat(
        aiRequest('/tool queryOrgMetrics {"metric":"users_by_department"}'),
      )
      const card = liveCard(
        frames(response.body).find((f) => f.type === 'tool-output-available')?.output,
      )
      expect(card).toMatchObject({ result: { metric: 'users_by_department', total: 2 } })
      const [row] = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(eq(aiToolExecutions.id, card.visibility === 'current' ? card.executionId : ''))
      expect(row?.snapshotJson).toMatchObject({
        requiredReadPermissions: ['user:read', 'department:read'],
      })
      await setScope('ALL', false)
      await api.chat(aiRequest('查看可用工具'))
      expect(api.visits.at(-1)?.payload.tools?.map((t) => t.name)).not.toContain('queryOrgMetrics')
    } finally {
      for (const row of original) {
        await db.adapterDb
          .update(departments)
          .set({ name: row.name })
          .where(eq(departments.id, row.id))
      }
      await api.close()
    }
  })

  it('仅动态上下文使请求超出窗口时，普通请求不调用模型，已提交审批保留回执', async () => {
    await setScope('ALL', true, true, writePermissions)
    const text = '请简短说明以下审批结果。\n用户已确认，操作已完成：创建系统公告草稿。'
    const staticCurrent = makeAiUserContext(text)
    const capacity =
      estimateAiTokens(AI_TEXT_PROMPT) +
      192 +
      256 +
      estimateAiTokens(staticCurrent.messages[0]) +
      24
    expect(
      buildModelContextWindow({
        instructions: AI_TEXT_PROMPT,
        current: staticCurrent,
        history: [],
        maxMessages: 10,
        maxInputTokens: capacity,
        contextWindowTokens: capacity,
        maxOutputTokens: 256,
        toolTokens: 0,
        supportsTools: false,
      }),
    ).not.toBeNull()
    const api = await build({
      AI_MODELS_JSON: JSON.stringify([
        ...models,
        { ...models[2], id: 'boundary', contextWindowTokens: capacity },
      ]),
    })
    try {
      expect((await api.chat(aiRequest(text, undefined, 'boundary'))).statusCode).toBe(400)
      expect(api.visits).toHaveLength(0)
      const card = approvalCard((await api.chat(noticeProposal('预算边界-' + randomUUID()))).body)
      const response = await api.chat(approve(card, 'boundary'))
      expect(receiptFrame(response.body)).toMatchObject({
        executionId: card.executionId,
        executionStatus: 'succeeded',
      })
      expect(frames(response.body)).toContainEqual(
        expect.objectContaining({
          type: 'data-continuation',
          data: { message: '模型上下文预算不足，未续写回复' },
        }),
      )
      expect(api.visits.map((visit) => visit.id)).toEqual(['fast'])
    } finally {
      await api.close()
    }
  })

  it('模型调用写工具前撤回写权限时只记录失败执行', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build(
      {},
      {
        beforeTool: () =>
          setScope(
            'ALL',
            true,
            true,
            writePermissions.filter((p) => p !== 'notice:write'),
          ),
      },
    )
    try {
      const response = await api.chat(noticeProposal('发卡前撤权'))
      expect(api.visits).toHaveLength(1)
      expect(frames(response.body)).toContainEqual(
        expect.objectContaining({
          type: 'data-tool-error',
          data: expect.objectContaining({ code: 'PERMISSION_DENIED' }),
        }),
      )
      expect(
        frames(response.body).find(({ type }) => type === 'tool-output-available')?.output,
      ).toMatchObject({ kind: 'recoverable_error' })
      const id = response.headers['x-ai-conversation-id'] as string
      const db = await dbRuntime.runPromise(DbService)
      expect(
        await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.conversationId, id)),
      ).toMatchObject([{ executionStatus: 'failed', errorCode: 'PERMISSION_DENIED' }])
    } finally {
      await api.close()
    }
  })

  it('写工具按三重权限和 ASCII 顺序公布，写单与可恢复审批卡一起落库', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    try {
      const result = await api.chat(noticeProposal('持久化审批卡片'))
      const card = approvalCard(result.body)
      expect(card).toMatchObject({
        toolName: 'createNoticeDraft',
        riskTier: 'write',
        changeSummary: '创建系统公告草稿',
        approvalStatus: 'pending',
        executionStatus: 'pending',
      })
      expect(card.args).toEqual({
        title: '持久化审批卡片',
        content: '等待人工审核的公告内容',
        noticeType: 'announcement',
        targetScope: 'all',
        targetDepartmentIds: [],
        targetRoleIds: [],
        isPinned: false,
      })
      const now = await dbRuntime.runPromise(Clock.currentTimeMillis)
      expect(Temporal.Instant.from(card.expiresAt!).epochMilliseconds - now).toBeGreaterThan(
        14 * 60_000,
      )
      const names = api.visits[0]?.payload.tools?.map(({ name }) => name) ?? []
      expect(names).toEqual(names.toSorted())
      expect(names).toEqual(
        expect.arrayContaining([
          'setUserStatus',
          'createNoticeDraft',
          'upsertDictItem',
          'updateSystemParam',
          'createExportJob',
        ]),
      )
      expect(api.visits).toHaveLength(1)
      expect(
        (await api.rpc('getConversation', { id: card.conversationId })).json().json
          .pendingApprovals,
      ).toContainEqual(card)
      const page = (await api.rpc('listMessages', { id: card.conversationId })).json().json
      expect(page.items[0].toolCards).toEqual([card])
      await setScope('ALL', true, true, ['notice:write'])
      await api.chat(noticeProposal('没有 AI 写权限'))
      expect(api.visits.at(-1)?.payload.tools?.map(({ name }) => name)).not.toContain(
        'createNoticeDraft',
      )
      await setScope('ALL', true, true, ['ai:mutate'])
      await api.chat(noticeProposal('没有公告写权限'))
      expect(api.visits.at(-1)?.payload.tools?.map(({ name }) => name)).not.toContain(
        'createNoticeDraft',
      )
    } finally {
      await api.close()
    }
  })

  it('收权后隐藏来源越界的审批卡，且不能使用原执行 ID 审批', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    try {
      const source = await api.chat(aiRequest('查用户'))
      const conversationId = sessionFrame.parse(frames(source.body)[0]).data.conversationId
      const title = '曾经查阅业务数据'
      const proposed = await api.chat({ ...noticeProposal(title), conversationId })
      const card = approvalCard(proposed.body)
      const before = await api.rpc('getConversation', { id: conversationId })
      expect(before.json().json.pendingApprovals).toEqual([card])

      await setScope('SELF_ONLY', true, true, writePermissions)
      const after = await api.rpc('getConversation', { id: conversationId })
      const hidden = { visibility: 'hidden', notice: '历史业务数据已隐藏' }
      expect(after.json().json.pendingApprovals).toEqual([hidden])
      const messages = await api.rpc('listMessages', { id: conversationId })
      expect(messages.json().json.items[0].toolCards).toEqual([hidden])

      const denied = await api.chat(approve(card))
      expect(denied.statusCode).toBe(403)
      expect(denied.json()).toMatchObject({ code: 'FORBIDDEN' })
      const db = await dbRuntime.runPromise(DbService)
      expect(await db.adapterDb.select().from(notices).where(eq(notices.title, title))).toEqual([])
      const [saved] = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(eq(aiToolExecutions.id, card.executionId))
      expect(saved).toMatchObject({ approvalStatus: 'pending', executionStatus: 'pending' })
    } finally {
      await api.close()
    }
  })

  it('审批校验来源快照凭证，成功回执在收权后仅重放终态', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    try {
      const source = await api.chat(aiRequest('查用户'))
      const conversationId = sessionFrame.parse(frames(source.body)[0]).data.conversationId
      const [read] = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(eq(aiToolExecutions.conversationId, conversationId))
      const title = '来源凭证验证-' + randomUUID()
      const card = approvalCard((await api.chat({ ...noticeProposal(title), conversationId })).body)
      const snapshot = read!.snapshotJson!
      const updateProof = (value: typeof snapshot | null) =>
        db.adapterDb
          .update(aiToolExecutions)
          .set({ snapshotJson: value })
          .where(eq(aiToolExecutions.id, read!.id))
      await updateProof(null)
      expect((await api.chat(approve(card))).statusCode).toBe(403)
      expect(await db.adapterDb.select().from(notices).where(eq(notices.title, title))).toEqual([])
      await updateProof(snapshot)
      const approval = await api.chat(approve(card))
      expect(receiptFrame(approval.body)).toMatchObject({
        executionStatus: 'succeeded',
        resultSummary: { resourceId: expect.any(String) },
      })
      await setScope('SELF_ONLY', true, true, writePermissions)
      const replay = await api.chat(approve(card))
      expect(receiptFrame(replay.body)).toMatchObject({
        executionStatus: 'succeeded',
        resultSummary: null,
      })
      expect(
        await db.adapterDb.select().from(notices).where(eq(notices.title, title)),
      ).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it.each(['null-sources', 'no-message'] as const)(
    '缺少来源证明 %s 时隐藏参数并拒绝确认',
    async (variant) => {
      await setScope('ALL', true, true, writePermissions)
      const api = await build()
      try {
        const title = '未知来源审批 ' + variant
        const card = approvalCard((await api.chat(noticeProposal(title))).body)
        const db = await dbRuntime.runPromise(DbService)
        if (variant === 'null-sources') {
          await db.adapterDb
            .update(aiMessages)
            .set({ sourceExecutionIds: null })
            .where(
              and(
                eq(aiMessages.conversationId, card.conversationId),
                eq(aiMessages.role, 'assistant'),
              ),
            )
        } else {
          await db.adapterDb
            .update(aiToolExecutions)
            .set({ messageId: null })
            .where(eq(aiToolExecutions.id, card.executionId))
        }
        const conversation = await api.rpc('getConversation', { id: card.conversationId })
        expect(conversation.json().json.pendingApprovals).toEqual([
          { visibility: 'hidden', notice: '历史业务数据已隐藏' },
        ])
        const denied = await api.chat(approve(card))
        expect(denied.statusCode).toBe(403)
        expect(denied.json()).toMatchObject({ code: 'FORBIDDEN' })
        expect(await db.adapterDb.select().from(notices).where(eq(notices.title, title))).toEqual(
          [],
        )
      } finally {
        await api.close()
      }
    },
  )

  it('安全和留存参数发卡前拒绝，伪造既存审批单确认时再次拒绝', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    const keys = [
      'sys.login_max_failures',
      'sys.audit_log_retention_days',
      'sys.ai_conversation_retention_days',
    ]
    const original = await db.adapterDb.select().from(params).where(inArray(params.key, keys))
    expect(original).toHaveLength(3)
    try {
      for (const param of original) {
        const response = await api.chat(
          toolMessage('updateSystemParam', { key: param.key, value: '99' }),
        )
        expect(frames(response.body)).toContainEqual(
          expect.objectContaining({
            type: 'data-tool-error',
            data: expect.objectContaining({ code: 'IMMUTABLE_RESOURCE' }),
          }),
        )
        const conversationId = response.headers['x-ai-conversation-id'] as string
        const existing = await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.conversationId, conversationId))
        expect(existing).toMatchObject([
          { executionStatus: 'failed', errorCode: 'IMMUTABLE_RESOURCE' },
        ])
        const [assistant] = await db.adapterDb
          .select()
          .from(aiMessages)
          .where(
            and(eq(aiMessages.conversationId, conversationId), eq(aiMessages.role, 'assistant')),
          )
        const [forged] = await db.adapterDb
          .insert(aiToolExecutions)
          .values({
            conversationId,
            messageId: assistant!.id,
            actorId: userMember,
            departmentId: deptRd,
            toolCallId: 'forged',
            toolName: 'updateSystemParam',
            riskTier: 'write',
            requiredPermission: 'param:write',
            argsJson: { id: param.id, value: '99' },
            approvalStatus: 'pending',
            executionStatus: 'pending',
            expiresAt: Temporal.Instant.fromEpochMilliseconds(
              await dbRuntime.runPromise(Clock.currentTimeMillis),
            ).add({ minutes: 15 }),
            traceId: 'forged-ai-param',
          })
          .returning()
        const decided = await api.chat({
          trigger: 'approve-tool',
          conversationId,
          executionId: forged!.id,
        })
        expect(decided.statusCode).toBe(409)
        expect(decided.json()).toMatchObject({
          code: 'CONFLICT',
          message: '审批提案快照缺失或已损坏，请重新发起',
        })
        const [row] = await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.id, forged!.id))
        expect(row?.approvalStatus).toBe('pending')
      }
      const extraField = await api.chat(
        toolMessage('updateSystemParam', {
          key: 'sys.site_name',
          isPublic: false,
          value: '越权字段',
        }),
      )
      expect(frames(extraField.body)).toContainEqual(
        expect.objectContaining({
          type: 'data-tool-error',
          data: expect.objectContaining({ code: 'INVALID_INPUT' }),
        }),
      )
      const siteKey = eq(params.key, 'sys.site_name')
      const [site] = await db.adapterDb.select().from(params).where(siteKey)
      expect(site?.isPublic).toBe(true)
      const beforeReadonly = approvalCard(
        (
          await api.chat(
            toolMessage('updateSystemParam', { key: 'sys.site_name', value: '参数应维持原值' }),
          )
        ).body,
      )
      await db.adapterDb.update(params).set({ isReadonly: true }).where(siteKey)
      try {
        const locked = await api.chat(
          toolMessage('updateSystemParam', { key: 'sys.site_name', value: '只读参数' }),
        )
        expect(frames(locked.body)).toContainEqual(
          expect.objectContaining({
            type: 'data-tool-error',
            data: expect.objectContaining({ code: 'IMMUTABLE_RESOURCE' }),
          }),
        )
        const confirmed = await api.chat(approve(beforeReadonly))
        expect(confirmed.json()).toMatchObject({ code: 'CONFLICT' })
      } finally {
        await db.adapterDb.update(params).set({ isReadonly: site!.isReadonly }).where(siteKey)
      }
      expect((await db.adapterDb.select().from(params).where(siteKey))[0]).toMatchObject({
        value: site!.value,
        description: site!.description,
        isReadonly: site!.isReadonly,
        isPublic: site!.isPublic,
      })
      expect(await db.adapterDb.select().from(params).where(inArray(params.key, keys))).toEqual(
        original,
      )
    } finally {
      await api.close()
    }
  })

  async function noticeWrites(title: string, executionId: string, trace: string) {
    const db = await dbRuntime.runPromise(DbService)
    return {
      notices: await db.adapterDb.select().from(notices).where(eq(notices.title, title)),
      logs: await db.adapterDb.select().from(auditLogs).where(eq(auditLogs.traceId, trace)),
      links: await db.adapterDb
        .select()
        .from(aiToolExecutionAuditLogs)
        .where(eq(aiToolExecutionAuditLogs.executionId, executionId)),
      keys: await db.adapterDb
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, executionId)),
    }
  }

  it('审批隔离会话，复验撤权，拒绝或过期只返回冲突，重复拒绝重放', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    try {
      const a = approvalCard((await api.chat(noticeProposal('同调用 ID 甲'))).body)
      const expiredTitle = `过期审批-${randomUUID()}`
      const b = approvalCard((await api.chat(noticeProposal(expiredTitle))).body)
      await db.adapterDb
        .update(aiToolExecutions)
        .set({ toolCallId: 'same-provider-call' })
        .where(inArray(aiToolExecutions.id, [a.executionId, b.executionId]))
      expect((await api.chat({ ...approve(b), conversationId: a.conversationId })).statusCode).toBe(
        404,
      )
      await setScope(
        'ALL',
        true,
        true,
        writePermissions.filter((perm) => perm !== 'ai:mutate'),
      )
      expect((await api.chat(approve(a))).statusCode).toBe(403)
      await setScope('ALL')
      const rejected = await api.chat(reject(a))
      const rejectedReceipt = receiptFrame(rejected.body)
      expect(rejectedReceipt).toMatchObject({
        executionId: a.executionId,
        approvalStatus: 'rejected',
        executionStatus: 'cancelled',
        resultSummary: null,
      })
      expect(receiptFrame((await api.chat(reject(a))).body)).toEqual(rejectedReceipt)
      await setScope('ALL', true, true, writePermissions)
      expect((await api.chat(approve(a))).statusCode).toBe(409)
      await db.adapterDb
        .update(aiToolExecutions)
        .set({
          expiresAt: Temporal.Instant.fromEpochMilliseconds(
            await dbRuntime.runPromise(Clock.currentTimeMillis),
          ).subtract({ seconds: 1 }),
        })
        .where(eq(aiToolExecutions.id, b.executionId))
      const trace = `expired-${randomUUID()}`
      const headers = { ...api.headers, 'x-trace-id': trace }
      expect((await api.chat(approve(b), headers)).statusCode).toBe(409)
      expect((await api.chat(reject(b), headers)).statusCode).toBe(409)
      expect(await noticeWrites(expiredTitle, b.executionId, trace)).toEqual({
        notices: [],
        logs: [],
        links: [],
        keys: [],
      })
      expect(
        (await api.rpc('getConversation', { id: b.conversationId })).json().json.pendingApprovals,
      ).toEqual([])
      const transferred = approvalCard((await api.chat(noticeProposal('调岗冻结审批'))).body)
      await setMember({ departmentId: deptOps })
      expect((await api.chat(approve(transferred))).statusCode).toBe(409)
      expect((await api.chat(reject(transferred))).statusCode).toBe(409)
      const [archived] = await db.adapterDb
        .select()
        .from(aiConversations)
        .where(eq(aiConversations.id, transferred.conversationId))
      expect(archived?.status).toBe('archived')
    } finally {
      await setMember({ departmentId: deptRd })
      await api.close()
    }
  })

  it('同单并发确认只写一次，确认拒绝互斥，按当前读权限重放详情', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    try {
      const title = `确认并发幂等-${randomUUID()}`
      const card = approvalCard((await api.chat(noticeProposal(title))).body)
      const trace = `double-${randomUUID()}`
      const headers = { ...api.headers, 'x-trace-id': trace }
      const responses = await Promise.all([
        api.chat(approve(card), headers),
        api.chat(approve(card), headers),
      ])
      expect(responses.map(({ statusCode }) => statusCode)).toEqual([200, 200])
      const firstReceipt = receiptFrame(responses[0]!.body)
      expect(firstReceipt).toMatchObject({
        approvalStatus: 'approved',
        executionStatus: 'succeeded',
        resultSummary: { resourceId: expect.any(String) },
      })
      expect(receiptFrame(responses[1]!.body)).toEqual(firstReceipt)
      expect((await api.chat(reject(card), headers)).statusCode).toBe(409)
      const saved = await noticeWrites(title, card.executionId, trace)
      expect(saved.notices).toHaveLength(1)
      expect(firstReceipt).toMatchObject({ resultSummary: { resourceId: saved.notices[0]?.id } })
      expect(saved.logs).toMatchObject([
        { action: 'notice:create', resourceId: saved.notices[0]?.id },
      ])
      expect(saved.links).toMatchObject([{ auditLogId: saved.logs[0]?.id }])
      expect(saved.keys).toHaveLength(1)

      await setScope(
        'ALL',
        true,
        true,
        writePermissions.filter((perm) => perm !== 'notice:read'),
      )
      const hidden = await api.chat(approve(card))
      expect(receiptFrame(hidden.body)).toMatchObject({
        executionStatus: 'succeeded',
        resultSummary: null,
      })
      const page = (await api.rpc('listMessages', { id: card.conversationId })).json().json
      expect(page.items.flatMap(({ toolCards }: { toolCards: unknown[] }) => toolCards)).toEqual([
        { visibility: 'hidden', notice: '历史业务数据已隐藏' },
      ])
      await setScope('ALL', true, true, writePermissions)
      const raceTitle = `竞态只容许一个决定-${randomUUID()}`
      const contest = approvalCard((await api.chat(noticeProposal(raceTitle))).body)
      const raceTrace = `race-${randomUUID()}`
      const raceHeaders = { ...api.headers, 'x-trace-id': raceTrace }
      const competing = await Promise.all([
        api.chat(approve(contest), raceHeaders),
        api.chat(reject(contest), raceHeaders),
      ])
      expect(competing.map(({ statusCode }) => statusCode).sort((a, b) => a - b)).toEqual([
        200, 409,
      ])
      const approved = competing[0].statusCode === 200
      const receipt = receiptFrame(competing[approved ? 0 : 1].body)
      const terminal = {
        executionId: contest.executionId,
        approvalStatus: approved ? 'approved' : 'rejected',
        executionStatus: approved ? 'succeeded' : 'cancelled',
      }
      const replay = await api.chat(approved ? approve(contest) : reject(contest), raceHeaders)
      expect(receiptFrame(replay.body)).toEqual(receipt)
      const history = (await api.rpc('listMessages', { id: contest.conversationId })).json().json
      expect(
        history.items.flatMap(({ toolCards }: { toolCards: unknown[] }) => toolCards),
      ).toMatchObject([terminal])
      const writes = await noticeWrites(raceTitle, contest.executionId, raceTrace)
      expect(writes.notices).toHaveLength(approved ? 1 : 0)
      expect(writes.keys).toHaveLength(approved ? 1 : 0)
      expect(writes.logs).toMatchObject(approved ? [{ resourceId: writes.notices[0]?.id }] : [])
      expect(writes.links).toMatchObject(approved ? [{ auditLogId: writes.logs[0]?.id }] : [])
      expect(receipt).toMatchObject({
        ...terminal,
        resultSummary: approved ? { resourceId: writes.notices[0]?.id } : null,
      })
    } finally {
      await api.close()
    }
  })

  it('正常 HTTP 审批中注入审批终态写入失败，业务、审计、关联、幂等全部回滚，重试只提交一次', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    try {
      const title = `公告事务回滚-${randomUUID()}`
      const card = approvalCard((await api.chat(noticeProposal(title))).body)
      const trace = `fallback-${randomUUID()}`
      const headers = { ...api.headers, 'x-trace-id': trace }
      await db.adapterDb.execute(
        sql.raw(`
        CREATE FUNCTION test_ai_fail_finish() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'test: fail AI completion';
        END;
        $$;
      `),
      )
      try {
        await db.adapterDb.execute(
          sql.raw(`
          CREATE TRIGGER test_ai_fail_finish BEFORE UPDATE ON ai_tool_executions
          FOR EACH ROW WHEN (NEW.execution_status = 'succeeded')
          EXECUTE FUNCTION test_ai_fail_finish();
        `),
        )
        expect((await api.chat(approve(card), headers)).statusCode).toBe(500)
      } finally {
        await db.adapterDb.execute(
          sql.raw('DROP TRIGGER IF EXISTS test_ai_fail_finish ON ai_tool_executions'),
        )
        await db.adapterDb.execute(sql.raw('DROP FUNCTION test_ai_fail_finish()'))
      }
      const records = () => noticeWrites(title, card.executionId, trace)
      expect(await records()).toEqual({ notices: [], logs: [], links: [], keys: [] })
      const [pending] = await db.adapterDb
        .select()
        .from(aiToolExecutions)
        .where(eq(aiToolExecutions.id, card.executionId))
      expect(pending).toMatchObject({ approvalStatus: 'pending', executionStatus: 'pending' })

      expect((await api.chat(approve(card), headers)).statusCode).toBe(200)
      const saved = await records()
      expect(saved.notices).toHaveLength(1)
      expect(saved.notices[0]).toMatchObject({ status: 'draft' })
      expect(saved.logs).toHaveLength(1)
      expect(saved.logs[0]).toMatchObject({
        action: 'notice:create',
        resourceId: saved.notices[0]?.id,
      })
      expect(saved.links).toHaveLength(1)
      expect(saved.links[0]?.auditLogId).toBe(saved.logs[0]?.id)
      expect(saved.keys).toHaveLength(1)
      expect(receiptFrame((await api.chat(approve(card), headers)).body)).toMatchObject({
        executionStatus: 'succeeded',
        resultSummary: { resourceId: saved.notices[0]?.id },
      })
      expect(await records()).toEqual(saved)
    } finally {
      await api.close()
    }
  })

  it('同一 Trace 的两次审批双向仅查询精确审计关联', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const headers = { ...api.headers, 'x-trace-id': `same-audit-${randomUUID()}` }
    try {
      const cards = [
        approvalCard((await api.chat(noticeProposal('精确审计甲'))).body),
        approvalCard((await api.chat(noticeProposal('精确审计乙'))).body),
      ]
      for (const card of cards) {
        expect((await api.chat(approve(card), headers)).statusCode).toBe(200)
      }
      const db = await dbRuntime.runPromise(DbService)
      const logs = await db.adapterDb
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.traceId, headers['x-trace-id']))
      expect(logs).toHaveLength(2)
      const [first, second] = await Promise.all(
        cards.map((card) =>
          api.rpc('listAuditToolExecutions', {
            conversationId: card.conversationId,
          }),
        ),
      )
      const a = first!.json().json.items[0]
      const b = second!.json().json.items[0]
      expect(
        [a, b].flatMap(({ auditLogIds }) => auditLogIds).sort((a, b) => a.localeCompare(b)),
      ).toEqual(logs.map(({ id }) => id).sort((a, b) => a.localeCompare(b)))
      expect(a.auditLogIds).toHaveLength(1)
      expect(b.auditLogIds).toHaveLength(1)
      expect(a.auditLogIds).not.toEqual(b.auditLogIds)
      for (const execution of [a, b]) {
        const resolved = await api.rpc('listAuditToolExecutions', {
          auditLogId: execution.auditLogIds[0],
        })
        expect(resolved.json().json.items).toEqual([execution])
      }
    } finally {
      await api.close()
    }
  })

  it('先发送提交回执，纯问答模型只处理授权文本，未知、跨策略、上下文不足与续写超时隔离', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const short = await build({ AI_STREAM_TIMEOUT_MS: '500' })
    try {
      const approvalIds: string[] = []
      for (const id of ['small', 'absent', 'other', 'tiny', 'slow']) {
        const title = `禁止外发的续写测试标题-${id}-${randomUUID()}`
        const card = approvalCard((await api.chat(noticeProposal(title))).body)
        const responder = id === 'slow' ? short : api
        const response = await responder.chat(approve(card, id))
        expect(response.statusCode).toBe(200)
        expect(frames(response.body)[0]).toMatchObject({
          type: 'data-execution',
          data: { executionStatus: 'succeeded', executionId: card.executionId },
        })
        const continuationFrames = frames(response.body).filter(
          ({ type }) => type === 'data-continuation',
        )
        expect(continuationFrames).toHaveLength(id === 'small' ? 0 : 1)
        expect(responder.visits.some((entry) => entry.id === id)).toBe(
          id === 'small' || id === 'slow',
        )
        approvalIds.push(card.executionId)
        const replay = await api.chat(approve(card, id))
        expect(receiptFrame(replay.body)).toEqual(receiptFrame(response.body))
        const db = await dbRuntime.runPromise(DbService)
        expect(
          await db.adapterDb.select().from(notices).where(eq(notices.title, title)),
        ).toHaveLength(1)
      }
      const visit = api.visits.find(({ id }) => id === 'small')?.payload
      expect(visit?.tools).toBeUndefined()
      expect(visit?.prompt.map(({ role }) => role)).toEqual(['system', 'assistant', 'user'])
      expect(JSON.stringify(visit)).toContain('创建系统公告草稿')
      expect(JSON.stringify(visit)).not.toContain('禁止外发的续写测试标题')
      expect(JSON.stringify(visit)).not.toContain(approvalIds[0])
    } finally {
      await api.close()
      await short.close()
    }
  })

  it('续写额度耗尽和真实连接丢失后仍重放成功终态', async () => {
    await setScope('ALL', true, true, writePermissions)
    const quota = await build(
      { AI_DAILY_TOKEN_BUDGET: '36000' },
      {
        doStream: () =>
          toolStep(
            'quota-write',
            'createNoticeDraft',
            { title: '续写额度用尽', content: '等待人工审核的公告内容' },
            stepUsage(35500, 200),
          ),
      },
    )
    try {
      const card = approvalCard((await quota.chat(noticeProposal('续写额度用尽'))).body)
      const response = await quota.chat(approve(card))
      expect(frames(response.body).map(({ type }) => type)).toEqual([
        'data-execution',
        'data-continuation',
        'finish',
      ])
      expect(receiptFrame(response.body)).toMatchObject({ executionStatus: 'succeeded' })
      expect(quota.visits).toHaveLength(1)
    } finally {
      await quota.close()
    }

    const api = await build()
    const title = `客户端停止读取审批响应-${randomUUID()}`
    try {
      const card = approvalCard((await api.chat(noticeProposal(title))).body)
      const address = await api.app.listen({ host: '127.0.0.1', port: 0 })
      const aborter = new AbortController()
      const response = await fetch(address + '/api/ai/chat', {
        method: 'POST',
        headers: { ...api.headers, 'content-type': 'application/json' },
        body: JSON.stringify(approve(card, 'slow')),
        signal: aborter.signal,
      })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let body = ''
      while (!body.includes('data-execution')) {
        const piece = await reader.read()
        if (piece.done) {
          throw new Error('客户端未收到审批提交事件')
        }
        body += decoder.decode(piece.value, { stream: true })
      }
      aborter.abort()
      await expect(reader.closed).rejects.toMatchObject({ name: 'AbortError' })
      const replay = await api.chat(approve(card))
      expect(receiptFrame(replay.body)).toMatchObject({ executionStatus: 'succeeded' })
      const db = await dbRuntime.runPromise(DbService)
      expect(
        await db.adapterDb.select().from(notices).where(eq(notices.title, title)),
      ).toHaveLength(1)
    } finally {
      await api.close()
    }
  })

  it('P4 切换隔离旧的未决字典工具，已提交的旧回执仍可查询', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = (await dbRuntime.runPromise(DbService)).adapterDb
    const label = '切换试验-' + randomUUID()
    const old = async () =>
      approvalCard(
        (
          await api.chat(
            toolMessage('upsertDictItem', {
              dictTypeId: SEED_IDS.dictUserStatus,
              value: randomUUID().slice(0, 10),
              label,
            }),
          )
        ).body,
      )
    try {
      vi.stubEnv('AGENT_WRITES', 'off')
      const committed = await old()
      expect(receiptFrame((await api.chat(approve(committed))).body)).toMatchObject({
        executionStatus: 'succeeded',
      })
      const pending = await old()
      vi.stubEnv('AGENT_WRITES', 'enabled')
      expect((await api.chat(approve(pending))).statusCode).toBe(409)
      vi.stubEnv('AGENT_WRITES', 'drain')
      expect((await api.chat(approve(pending))).statusCode).toBe(409)
      expect(receiptFrame((await api.chat(approve(committed))).body)).toMatchObject({
        executionStatus: 'succeeded',
      })
      expect((await api.chat(reject(pending))).statusCode).toBe(200)
      expect(await db.$count(dictItems, eq(dictItems.label, label))).toBe(1)
    } finally {
      vi.unstubAllEnvs()
      await api.close()
    }
  })

  it('AI 写卡片确认导出时预算缺失，返回 503，恢复预算后同一卡片只创建一个任务', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    const count = () => db.adapterDb.$count(exportJobs, eq(exportJobs.ownerId, userMember))
    try {
      const card = approvalCard(
        (await api.chat(toolMessage('createExportJob', { jobType: 'dicts' }))).body,
      )
      const before = await count()
      vi.stubEnv('NODE_ENV', 'development')
      vi.stubEnv('VERLUMA_TRANSFER_BUDGET', '')
      const refused = await api.chat(approve(card))
      expect(refused.statusCode).toBe(503)
      expect(refused.json()).toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
      expect(await count()).toBe(before)
      vi.unstubAllEnvs()
      expect((await api.chat(approve(card))).statusCode).toBe(200)
      expect((await api.chat(approve(card))).statusCode).toBe(200)
      expect(await count()).toBe(before + 1)
    } finally {
      vi.unstubAllEnvs()
      await api.close()
    }
  })

  it('四种业务适配器保留合同字段、业务校验和事务写入', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    const [site] = await db.adapterDb.select().from(params).where(eq(params.key, 'sys.site_name'))
    const [dict] = await db.adapterDb.select().from(dictItems).limit(1)
    const label = `AI 审批新增-${randomUUID()}`
    try {
      const attempts = [
        toolMessage('setUserStatus', { id: userMember, status: 'active' }),
        toolMessage('updateSystemParam', { id: site!.id, description: 'AI 审批更新说明' }),
        toolMessage('upsertDictItem', {
          dictTypeId: dict!.dictTypeId,
          value: randomUUID().slice(0, 10),
          label,
        }),
        toolMessage('upsertDictItem', { id: dict!.id, label: 'AI 审批更新' }),
        toolMessage('createExportJob', { jobType: 'dicts' }),
      ]
      const outcomes: unknown[] = []
      for (const request of attempts) {
        const card = approvalCard((await api.chat(request)).body)
        const response = await api.chat(approve(card))
        expect(response.statusCode).toBe(200)
        const receipt = receiptFrame(response.body)
        expect(receipt).toMatchObject({
          executionStatus: 'succeeded',
          resultSummary: { resourceId: expect.any(String) },
        })
        outcomes.push(receipt)
      }
      expect(
        (await db.adapterDb.select().from(params).where(eq(params.id, site!.id)))[0]?.description,
      ).toBe('AI 审批更新说明')
      expect(
        await db.adapterDb.select().from(dictItems).where(eq(dictItems.label, label)),
      ).toHaveLength(1)
      expect(
        (await db.adapterDb.select().from(dictItems).where(eq(dictItems.id, dict!.id)))[0]?.label,
      ).toBe('AI 审批更新')
      const exportedId = z
        .object({ resultSummary: z.object({ resourceId: z.uuid() }) })
        .parse(outcomes.at(-1)).resultSummary.resourceId
      const [exported] = await db.adapterDb
        .select()
        .from(exportJobs)
        .where(eq(exportJobs.id, exportedId))
      expect(exported).toMatchObject({ ownerId: userMember, jobType: 'dicts' })
    } finally {
      await db.adapterDb
        .update(params)
        .set({ description: site!.description })
        .where(eq(params.id, site!.id))
      await db.adapterDb
        .update(dictItems)
        .set({ label: dict!.label })
        .where(eq(dictItems.id, dict!.id))
      await api.close()
    }
  })

  it('留存按配置删除跨两批会话，级联消息与关联，保留期内会话和业务审计', async () => {
    await setScope('ALL', true, true, writePermissions)
    const api = await build()
    const db = await dbRuntime.runPromise(DbService)
    const retention = eq(params.key, 'sys.ai_conversation_retention_days')
    const [original] = await db.adapterDb.select().from(params).where(retention)
    try {
      const card = approvalCard((await api.chat(noticeProposal('留存清理受控写入'))).body)
      expect((await api.chat(approve(card))).statusCode).toBe(200)
      const retained = approvalCard((await api.chat(noticeProposal('留存期内会话'))).body)
      const [linked] = await db.adapterDb
        .select()
        .from(aiToolExecutionAuditLogs)
        .where(eq(aiToolExecutionAuditLogs.executionId, card.executionId))
      const old = Temporal.Instant.fromEpochMilliseconds(
        await dbRuntime.runPromise(Clock.currentTimeMillis),
      ).subtract({ hours: 25 * 24 })
      await db.adapterDb.update(params).set({ value: '20' }).where(retention)
      await db.adapterDb
        .update(aiConversations)
        .set({ createdAt: old, lastMessageAt: old })
        .where(eq(aiConversations.id, card.conversationId))
      await db.adapterDb.insert(aiConversations).values(
        Array.from({ length: 1000 }, () => ({
          userId: userMember,
          departmentId: deptRd,
          title: '留存测试旧会话',
          modelId: 'fast',
          egressPolicyId: 'local',
          createdAt: old,
          lastMessageAt: old,
        })),
      )
      const [task] = createAiTasks()
      expect(task.name).toBe('system.ai.cleanup-retention')
      expect(task.onCrons).toEqual(['15 3 * * *'])
      const count = await api.runtime.runPromise(
        task.execute(
          {},
          {
            attempt: 1,
            runId: 'ai-retention',
            taskName: task.name,
            traceId: 'ai-retention',
            signal: new AbortController().signal,
          },
        ),
      )
      expect(count).toEqual({ retentionDays: 20, deletedCount: 1001 })
      expect(
        await db.adapterDb
          .select()
          .from(aiConversations)
          .where(eq(aiConversations.id, retained.conversationId)),
      ).toHaveLength(1)
      expect(
        await db.adapterDb
          .select()
          .from(aiMessages)
          .where(eq(aiMessages.conversationId, card.conversationId)),
      ).toEqual([])
      expect(
        await db.adapterDb
          .select()
          .from(aiToolExecutions)
          .where(eq(aiToolExecutions.id, card.executionId)),
      ).toEqual([])
      expect(
        await db.adapterDb
          .select()
          .from(aiToolExecutionAuditLogs)
          .where(eq(aiToolExecutionAuditLogs.executionId, card.executionId)),
      ).toEqual([
        expect.objectContaining({
          auditLogId: linked!.auditLogId,
          executionId: card.executionId,
        }),
      ])
      expect(
        await db.adapterDb.select().from(auditLogs).where(eq(auditLogs.id, linked!.auditLogId)),
      ).toHaveLength(1)
    } finally {
      await db.adapterDb.update(params).set({ value: original!.value }).where(retention)
      await api.close()
    }
  })
})
