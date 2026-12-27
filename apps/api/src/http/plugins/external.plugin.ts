import { createHash, createHmac, randomUUID } from 'node:crypto'

import {
  createMcpHandler,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server'
import { Clock, Context, Effect, Exit, Option } from 'effect'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'

import {
  checkQuota,
  denied,
  recordAccess,
  resolveAccess,
  type ExternalAccess,
  type ExternalResource,
} from '#features/external/service'
import {
  ExternalAuthority,
  inspectToken,
  recheckDelegation,
  type Delegation,
} from '#infra/external-authority'
import type { ExternalConfig } from '#infra/external-config'
import { RedisService } from '#infra/redis.layer'
import type { PublishQuery } from '#shared/agent-query'
import { appError, type AppError } from '#shared/errors'
import type { AppRouterServices } from '#shared/module-manifest'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import type { Permission } from '@verluma/contract'
import { CurrentWideEvent, wideEventContext, type WideEventCollector } from '@verluma/runtime'

import {
  externalQueries,
  externalRegistrars,
  externalSkills,
} from '../../composition/external.gen.ts'

type Services = AppRouterServices | CurrentActor
type Scope = Delegation['scopes'][number]
type ToolPolicy = {
  resource: ExternalResource
  required: readonly Permission[]
  scopes: readonly Scope[]
  output?: z.ZodObject | undefined
  outcome?: (result: unknown) => string
}
export interface ExternalPublisher {
  config: ExternalConfig
  access: ExternalAccess
  publish: <S extends z.ZodObject>(
    policy: ToolPolicy,
    name: string,
    description: string,
    inputSchema: S,
    execute: (input: z.output<S>) => Effect.Effect<unknown, AppError, Services>,
  ) => void
}

type ReadScope = Scope & Permission
const queries: readonly {
  required: ReadScope | readonly ReadScope[]
  externalScope?: Scope
  resource?: ExternalResource
  publishIfAllowed: (register: PublishQuery, allowed: ReadonlySet<string>) => void
}[] = externalQueries
const registrars: readonly {
  permissions: readonly Permission[]
  register: (publisher: ExternalPublisher) => void
}[] = externalRegistrars
const candidates = [
  ...new Set([
    ...queries.flatMap((query) => query.required),
    ...registrars.flatMap((registrar) => registrar.permissions),
  ]),
]

const endpoint = '/api/admin/mcp'
const metadata = '/.well-known/oauth-protected-resource' + endpoint
const limit = 32768
function challenge(config: ExternalConfig) {
  return 'Bearer resource_metadata="' + new URL(metadata, config.resource).href + '"'
}
const call = z.object({
  id: z.union([z.string(), z.int()]).optional(),
  method: z.literal('tools/call'),
  params: z.object({ name: z.string(), arguments: z.unknown().optional() }),
})

async function readResponse(reply: Response) {
  if (!reply.body) {
    return Buffer.alloc(0)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  // 只保留足以判断超限的一个额外字节，调用方记录失败后拒绝交付整包。
  for await (const chunk of reply.body) {
    const part = chunk.subarray(0, limit + 1 - size)
    chunks.push(part)
    size += part.byteLength
    if (size > limit) {
      break
    }
  }
  return Buffer.concat(chunks, size)
}

// 保留 SDK 的权限过滤结果、协议校验和 schema 编码。每次翻页重新取当前目录，
// 目录或委托有变化时废弃游标，避免按旧偏移量跳过或重复返回工具。
function paginate(server: McpServer, config: ExternalConfig, grant: Delegation) {
  server.server.use('tools/list', async (request, ctx, next) => {
    const result = await next(request, ctx)
    const all: unknown[] = z.array(z.unknown()).parse(result.tools)
    const cursor = request.params?.cursor
    const base = Buffer.byteLength(
      JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ...result, tools: [] } }),
    )
    // 兼容旧版 HTTP 的单个 SSE 消息帧。最终整包在传输层再次限长。
    const budget = limit - base - Buffer.byteLength('event: message\ndata: \n\n')
    const encoded = all.map((tool) => JSON.stringify(tool))
    const sizes = encoded.map((text) => Buffer.byteLength(text))
    if (cursor === undefined && sizes.reduce((bytes, size) => bytes + size + 1, -1) <= budget) {
      return result
    }
    const catalog = createHash('sha256')
    for (const text of encoded) {
      catalog.update(text)
    }
    const fingerprint = catalog.digest('base64url')
    const encode = (offset: number) =>
      offset +
      '.' +
      createHmac('sha256', config.secret)
        .update(
          JSON.stringify([
            'tools/list',
            grant.subject,
            grant.clientUuid,
            grant.consent,
            grant.session,
            fingerprint,
            offset,
          ]),
        )
        .digest('base64url')
    let start = 0
    if (cursor !== undefined) {
      start = typeof cursor === 'string' ? Number(cursor.split('.')[0]) : NaN
      if (
        !Number.isSafeInteger(start) ||
        start <= 0 ||
        start >= all.length ||
        cursor !== encode(start)
      ) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          '工具目录已变化或游标无效，请重新获取目录。',
        )
      }
    }
    // HMAC 的长度固定，页内只需计算偏移量增加的十进制位数。
    const cursorBytes = Buffer.byteLength(',"nextCursor":"' + encode(0) + '"') - 1
    let end = start
    let bytes = 0
    while (end < all.length) {
      const size = bytes + (end === start ? 0 : 1) + sizes[end]!
      const extra = end + 1 === all.length ? 0 : cursorBytes + String(end + 1).length
      if (size + extra > budget) {
        break
      }
      bytes = size
      end++
    }
    if (start === end) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        '单个工具说明过长，请联系管理员精简工具说明。',
      )
    }
    return {
      ...result,
      tools: all.slice(start, end),
      ...(end < all.length && { nextCursor: encode(end) }),
    }
  })
}

const tooLarge = {
  isError: true,
  content: [{ type: 'text' as const, text: '结果过大，请减小每页数量或缩小查询范围。' }],
}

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
  // 即使交集为空也要挂载 tools/list，否则 SDK 会将空目录当成不支持该方法。
  const server = new McpServer(
    { name: 'verluma-admin', version: '0.1.0' },
    { capabilities: { tools: { listChanged: false } } },
  )
  paginate(server, config, access.grant)
  const tools = new Map<string, { valid: boolean; resource: ExternalResource }>()
  const missing = new Map<string, ToolPolicy>()
  const names = new Set<string>()
  let outcome = 'rejected'
  const parsed = call.safeParse(body)
  const publish: ExternalPublisher['publish'] = (
    policy,
    name,
    description,
    inputSchema,
    execute,
  ) => {
    if (names.has(name)) {
      throw new Error('外部工具重名')
    }
    names.add(name)
    if (
      !policy.required.every((action) => access.allowed.has(action)) ||
      !policy.scopes.every((scope) => access.clientScopes.includes(scope))
    ) {
      return
    }
    if (!policy.scopes.every((scope) => access.grant.scopes.includes(scope))) {
      missing.set(name, policy)
      return
    }
    const params = parsed.data?.params
    const valid =
      params?.name !== name ||
      inputSchema.safeParse(params.arguments === undefined ? {} : params.arguments).success
    tools.set(name, { valid, resource: policy.resource })
    // SDK 仍负责协议错误的优先级。原始参数不合规时绝不能向它提供可执行的回调。
    if (!valid) {
      return
    }
    const schema: StandardSchemaWithJSON<unknown, z.output<typeof inputSchema>> = inputSchema
    server.registerTool(
      name,
      { description, inputSchema: schema, ...(policy.output && { outputSchema: policy.output }) },
      async (args, ctx) => {
        const result = await run(execute(args), {
          signal: AbortSignal.any([signal, ctx.mcpReq.signal]),
        })
        if (Exit.isSuccess(result)) {
          const checked = policy.output?.safeParse(result.value)
          const text = JSON.stringify(checked ? checked.data : result.value)
          if (text && Buffer.byteLength(text) > limit / 2) {
            outcome = 'failed'
            return tooLarge
          }
          if (text) {
            outcome = policy.outcome?.(result.value) ?? 'success'
            return {
              content: [{ type: 'text' as const, text }],
              ...(checked?.success && { structuredContent: checked.data }),
            }
          }
        }
        outcome = 'failed'
        return {
          isError: true,
          content: [{ type: 'text' as const, text: '操作未完成，请在管理台核对。' }],
        }
      },
    )
  }
  for (const query of queries) {
    const { resource } = query
    const required = typeof query.required === 'string' ? [query.required] : query.required
    const scopes = query.externalScope ? [...required, query.externalScope] : required
    if (!resource) {
      throw new Error('外部查询缺少审计资源')
    }
    query.publishIfAllowed(
      (name, description, schema, execute, output) =>
        publish({ resource, required, scopes, output }, name, description, schema, execute),
      access.allowed,
    )
  }
  for (const { register } of registrars) {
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
  if (available.length) {
    publish(
      {
        resource: 'business_skill',
        required: [],
        scopes: ['skills:read'],
        output: z.strictObject({ name: z.string(), body: z.string(), version: z.string() }),
      },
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
  const name = parsed.data?.params.name
  const tool = name && tools.get(name)
  const handler = createMcpHandler(() => server)
  try {
    const reply = await handler.fetch(
      new Request(config.resource, { method: 'POST', headers, signal }),
      { parsedBody: body },
    )
    // SSE 在消费响应体期间才完成工具调用，须等回调写入最终审计结果。
    const buffer = await readResponse(reply)
    // 由 SDK 优先验证版本、元数据和镜像头，协议拒绝不能变成授权提示或参数错误。
    if (reply.ok && parsed.success) {
      const { id, params } = parsed.data
      const policy = missing.get(params.name)
      if (policy) {
        return {
          status: 403,
          headers: new Headers({
            'www-authenticate':
              challenge(config) +
              ', error="insufficient_scope", scope="' +
              policy.scopes.join(' ') +
              '"',
          }),
          buffer: Buffer.alloc(0),
          operation: params.name,
          resource: policy.resource,
          outcome: 'insufficient_scope',
        }
      }
      if (tool && buffer.length > limit) {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          buffer: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result: tooLarge })),
          operation: params.name,
          resource: tool.resource,
          outcome: 'failed',
        }
      }
      // 隐藏工具与未知工具同形。参数错误是可修正的工具结果，不回显 SDK 的输入诊断。
      if (!tool || !tool.valid) {
        const result = tool
          ? {
              result: {
                isError: true,
                content: [{ type: 'text', text: '工具参数无效，请核对输入。' }],
              },
            }
          : { error: { code: -32602, message: '未找到工具。' } }
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          buffer: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...result })),
          operation: tool ? params.name : 'unknown',
          resource: tool ? tool.resource : ('external' as const),
          outcome,
        }
      }
    }
    return {
      status: reply.status,
      operation: tool ? name : null,
      resource: tool ? tool.resource : ('external' as const),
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
  const oversized = response.buffer.length > limit
  if (response.operation) {
    yield* recordAccess(
      access,
      response.resource,
      response.operation,
      oversized ? 'failed' : response.outcome,
    )
  }
  if (oversized) {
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
    const access = yield* resolveAccess(grant, randomUUID(), candidates)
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
  // 无状态入口没有独立事件流或可终止的会话。
  app.route({
    method: ['GET', 'DELETE'],
    url: endpoint,
    handler: async (_request, reply) => reply.header('allow', 'POST').code(405).send(),
  })
  app.post(endpoint, { bodyLimit: 8192 }, async (request, reply) => {
    reply.header('cache-control', 'no-store')
    const origin = request.headers.origin
    if (origin !== undefined && origin !== new URL(config.resource).origin) {
      return reply.code(403).send()
    }
    const token = request.headers.authorization?.match(/^Bearer ([a-z0-9._~+/-]+=*)$/i)?.[1]
    if (!token) {
      return reply.header('www-authenticate', challenge(config)).code(401).send()
    }
    if (
      !z.object({ jsonrpc: z.literal('2.0'), method: z.string() }).safeParse(request.body).success
    ) {
      return reply.code(400).send()
    }
    const headers = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (
        (key.startsWith('mcp-') || key === 'content-type' || key === 'accept') &&
        typeof value === 'string'
      ) {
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
        reply.header('www-authenticate', challenge(config) + ', error="invalid_token"')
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
