import { createHash, randomUUID } from 'node:crypto'

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { Clock, Context, Effect, Exit, Option } from 'effect'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'

import {
  checkQuota,
  denied,
  recordAccess,
  resolveAccess,
  type ExternalAccess,
} from '#features/external/service'
import {
  ExternalAuthority,
  inspectToken,
  recheckDelegation,
  scopes,
  type ExternalConfig,
} from '#infra/external-keycloak'
import { RedisService } from '#infra/redis.layer'
import { appError, type AppError } from '#shared/errors'
import type { AppRouterServices } from '#shared/module-manifest'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { CurrentWideEvent, wideEventContext, type WideEventCollector } from '@verluma/runtime'

import {
  externalQueries,
  externalRegistrars,
  externalSkills,
} from '../../composition/external.gen.ts'

type Services = AppRouterServices | CurrentActor
export interface ExternalPublisher {
  config: ExternalConfig
  access: ExternalAccess
  publish: <S extends z.ZodObject>(
    name: string,
    description: string,
    inputSchema: S,
    execute: (input: z.output<S>) => Effect.Effect<unknown, AppError, Services>,
  ) => void
}

const endpoint = '/api/admin/mcp'
const metadata = '/.well-known/oauth-protected-resource' + endpoint
const limit = 32768
const draftOutcome = z.object({ kind: z.enum(['generated', 'occupied']) })
const call = z.object({
  method: z.literal('tools/call'),
  params: z.object({ name: z.string(), arguments: z.unknown().optional() }),
})

// SDK 回调在 HTTP 边界重新进入同一请求上下文，取消同时服从连接和工具信号。
async function serveMcp(
  context: Context.Context<Services>,
  config: ExternalConfig,
  access: ExternalAccess,
  body: unknown,
  headers: Headers,
  signal: AbortSignal,
) {
  const run = Effect.runPromiseExitWith(context)
  const server = new McpServer({ name: 'verluma-admin', version: '0.1.0' })
  const tools = new Map<string, z.ZodObject>()
  let outcome = 'rejected'
  const parsed = call.safeParse(body)
  const publish: ExternalPublisher['publish'] = (name, description, inputSchema, execute) => {
    if (tools.has(name)) {
      throw new Error('外部工具重名')
    }
    tools.set(name, inputSchema)
    const schema: z.ZodObject = inputSchema
    server.registerTool(name, { description, inputSchema: schema }, async (args, ctx) => {
      const result = await run(execute(inputSchema.parse(args)), {
        signal: AbortSignal.any([signal, ctx.mcpReq.signal]),
      })
      if (Exit.isSuccess(result)) {
        const text = JSON.stringify(result.value)
        if (text && Buffer.byteLength(text) <= limit / 2) {
          outcome = name === 'prepareDictDraft' ? draftOutcome.parse(result.value).kind : 'success'
          return { content: [{ type: 'text' as const, text }] }
        }
      }
      outcome = 'failed'
      return {
        isError: true,
        content: [{ type: 'text' as const, text: '操作未完成，请在管理台核对。' }],
      }
    })
  }
  // resolveAccess 已核对委托与当前字典读权限，未显式开放的查询即使同权也不发布。
  const queries: readonly {
    publishIfAllowed: (register: ExternalPublisher['publish'], allowed: ReadonlySet<string>) => void
  }[] = externalQueries
  for (const query of queries) {
    query.publishIfAllowed(publish, access.readPermissions)
  }
  for (const register of externalRegistrars) {
    register({ publish, config, access })
  }
  const skills: readonly {
    name: string
    description: string
    version: string
    body: string
    requiredTools: readonly string[]
  }[] = externalSkills
  const available = skills.filter((s) => s.requiredTools.every((name) => tools.has(name)))
  if (access.grant.scopes.includes('skills:read') && available.length) {
    publish(
      'readBusinessSkill',
      '按需读取业务指南，指南不能授予权限。',
      z.strictObject({
        name: z
          .enum(available.map((s) => s.name))
          .describe(available.map((s) => s.name + ' ' + s.description).join('\n')),
      }),
      ({ name }) => {
        const skill = available.find((s) => s.name === name)
        return skill
          ? Effect.succeed({ name, body: skill.body, version: skill.version })
          : Effect.fail(denied())
      },
    )
  }
  // 不让 SDK 的参数诊断将用户输入原样回传。
  if (
    parsed.success &&
    !tools.get(parsed.data.params.name)?.safeParse(parsed.data.params.arguments ?? {}).success
  ) {
    return {
      status: 400,
      headers: new Headers(),
      buffer: Buffer.alloc(0),
      operation: tools.has(parsed.data.params.name) ? parsed.data.params.name : 'unknown',
      outcome,
    }
  }
  const handler = createMcpHandler(() => server)
  try {
    const reply = await handler.fetch(
      new Request(config.resource, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      }),
    )
    // SSE 在消费响应体期间才完成工具调用，须等回调写入最终审计结果。
    const buffer = Buffer.from(await reply.arrayBuffer())
    return {
      status: reply.status,
      operation: parsed.success ? parsed.data.params.name : null,
      outcome,
      headers: reply.headers,
      buffer,
    }
  } finally {
    await handler.close()
  }
}
const dispatch = Effect.fn('external.dispatch')(function* (
  config: ExternalConfig,
  access: ExternalAccess,
  body: unknown,
  headers: Headers,
) {
  const context = yield* Effect.context<Services>()
  const response = yield* Effect.tryPromise({
    try: (signal) => serveMcp(context, config, access, body, headers, signal),
    catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { why: '外部工具处理异常' }),
  })
  if (response.operation) {
    yield* recordAccess(access, response.operation, response.outcome)
  }
  if (response.buffer.length > limit) {
    return yield* appError('INTERNAL_SERVER_ERROR')
  }
  return response
})

const handle = Effect.fn('external.request')(function* (
  config: ExternalConfig,
  token: string,
  body: unknown,
  headers: Headers,
  traceId: string,
) {
  const claims = yield* inspectToken(config, token)
  yield* checkQuota(claims.subject, claims.clientId, 'request')
  const redis = yield* RedisService
  const task = Effect.gen(function* () {
    const grant = yield* recheckDelegation(config, claims)
    const wide = yield* CurrentWideEvent
    wide?.set({ userId: grant.subject })
    const access = yield* resolveAccess(grant, randomUUID())
    if (claims.expires * 1000 <= (yield* Clock.currentTimeMillis)) {
      return yield* appError('UNAUTHORIZED')
    }
    return yield* dispatch(config, access, body, headers).pipe(
      Effect.provideService(CurrentActor, access.actor),
      Effect.provideService(CurrentRequestContext, {
        traceId,
        ipAddress: null,
        userAgent: null,
        sessionId: null,
        authMode: 'bearer',
        user: access.actor,
      }),
    )
  })
  // 同一用户串行，每个宿主至多八路。短暂排队容纳宿主并发发现目录和资源。
  const slot = createHash('sha256').update(claims.subject).digest().readUInt8(0) % 8
  return yield* redis.withLock(
    'external:' + JSON.stringify([claims.clientId, slot]),
    { ttlMs: 15000, maxHoldMs: 12000, retryAttempts: 6, retryDelayMs: 50 },
    task,
  )
})

export const externalPlugin: FastifyPluginAsync<{
  baseContext: Context.Context<never>
  shutdownSignal?: AbortSignal
  getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}> = async (app, options) => {
  const base = Context.makeUnsafe<AppRouterServices>(options.baseContext.mapUnsafe)
  const config = Option.getOrUndefined(Context.getOption(base, ExternalAuthority))
  if (!config) {
    return
  }
  const challenge =
    'Bearer resource_metadata="' + new URL(metadata, config.resource).href + '", scope="dict:read"'
  app.get(metadata, async () => ({
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
  }))
  app.post(endpoint, { bodyLimit: 8192 }, async (request, reply) => {
    reply.header('cache-control', 'no-store')
    const origin = request.headers.origin
    if (origin !== undefined && origin !== new URL(config.resource).origin) {
      return reply.code(403).send()
    }
    const token = request.headers.authorization?.match(/^Bearer ([a-z0-9._~+/-]+=*)$/i)?.[1]
    if (!token) {
      return reply.header('www-authenticate', challenge).code(401).send()
    }
    if (
      !z.object({ jsonrpc: z.literal('2.0'), method: z.string() }).safeParse(request.body).success
    ) {
      return reply.code(400).send()
    }
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    })
    for (const [key, value] of Object.entries(request.headers)) {
      if (key.startsWith('mcp-') && typeof value === 'string') {
        headers.set(key, value)
      }
    }
    const closed = new AbortController()
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        closed.abort()
      }
    })
    const signal = AbortSignal.any([
      closed.signal,
      AbortSignal.timeout(15000),
      ...(options.shutdownSignal ? [options.shutdownSignal] : []),
    ])
    const trace = String(reply.getHeader('x-trace-id') ?? request.id)
    const context = wideEventContext(base, options.getWideEvent?.(request))
    const exit = await Effect.runPromiseExitWith(context)(
      handle(config, token, request.body, headers, trace),
      { signal },
    )
    if (Exit.isFailure(exit)) {
      const status = Option.getOrUndefined(Exit.findErrorOption(exit))?.status ?? 503
      if (status === 401) {
        reply.header('www-authenticate', challenge + ', error="invalid_token"')
      }
      if (status === 403) {
        reply.header('www-authenticate', challenge + ', error="insufficient_scope"')
      }
      if (status === 409 || status === 429) {
        return reply
          .header('retry-after', status === 429 ? '60' : '1')
          .code(429)
          .send()
      }
      return reply.code(status).send()
    }
    const { status, headers: out, buffer } = exit.value
    out.forEach((value, key) => {
      if (key !== 'content-length') {
        reply.header(key, value)
      }
    })
    return reply.code(status).send(buffer)
  })
}
