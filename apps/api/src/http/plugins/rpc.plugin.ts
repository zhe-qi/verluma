import { getOpenAPIMeta } from '@orpc/openapi'
import { type AnyRouter } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fastify'
import {
  GetMethodCsrfProtectionHandlerPlugin,
  RequestLimitHandlerPlugin,
} from '@orpc/server/plugins'
import { type Context } from 'effect'
import { type FastifyInstance, type FastifyRequest } from 'fastify'

import { type AuthServiceShape } from '#infra/auth.layer'
import { type AppEnv } from '#infra/env'
import {
  ORPC_ERROR_STATUS_MAP,
  createAccessMetaInterceptor,
  type OrpcHandlerContext,
} from '#shared/orpc'
import { SCOPE_DEFINITIONS, isContractScope, type ContractScope } from '@verluma/contract'
import { formatErrorMessage } from '@verluma/contract/errors'
import { type EffectRuntimeLike, type WideEventCollector } from '@verluma/runtime'

import {
  createOrpcRequestContextFromBase,
  registerRawBodyParser,
  type AuthMode,
} from '../context.ts'
import { devInputInterceptors } from '../dev-detail.ts'
import { getReplyTraceId, normalizeOrigin, sendHttpError } from '../utils.ts'

export interface RpcPluginOptions {
  readonly env: AppEnv
  readonly auth: AuthServiceShape
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly routers: Record<ContractScope, AnyRouter>
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
  /** 覆盖原始流透传的最大请求体上限（字节），默认 1 MiB */
  readonly maxBodySize: number
}

/** CSRF 校验仅依赖方法与少量请求头，抽窄端口便于纯单元测试 */
export interface CsrfCheckRequest {
  readonly method: string
  readonly headers: {
    readonly origin?: string | string[] | undefined
    readonly referer?: string | string[] | undefined
    readonly 'sec-fetch-site'?: string | string[] | undefined
    readonly cookie?: string | string[] | undefined
    readonly authorization?: string | string[] | undefined
  }
}

/**
 * 浏览器 Cookie 作用域非 GET CSRF 校验，只对实际携带 Cookie 的请求生效（不影响纯 Bearer 客户端）：
 * 存在 `Origin` 时必须在可信白名单内；缺失 `Origin` 时允许可信 `Referer` 或 `Sec-Fetch-Site: same-origin`；
 * `Sec-Fetch-Site: cross-site` 一律拒绝；其余情况（含三个头全部缺失）fail-closed 拒绝。
 */
export function isCookieCsrfAllowed(
  request: CsrfCheckRequest,
  trustedOrigins: ReadonlySet<string>,
): boolean {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
    return true
  }

  const cookieHeader = request.headers.cookie
  const hasCookie =
    typeof cookieHeader === 'string'
      ? cookieHeader.trim().length > 0
      : Array.isArray(cookieHeader)
        ? cookieHeader.some((value) => value.trim().length > 0)
        : false
  // 未携带 Cookie 的请求不经过 Cookie 作用域 CSRF 闸门，纯 Authorization: Bearer 客户端不受影响
  if (!hasCookie) {
    return true
  }

  const secFetchSite = request.headers['sec-fetch-site']
  const normalizedSecFetchSite =
    typeof secFetchSite === 'string' ? secFetchSite.toLowerCase() : null
  // 浏览器声明 cross-site 时无条件拒绝，即使同时伪造了可信 Origin
  if (normalizedSecFetchSite === 'cross-site') {
    return false
  }

  const originHeader = request.headers.origin
  const hasOrigin = typeof originHeader === 'string' && originHeader.length > 0
  if (hasOrigin) {
    // 浏览器正常发出的 Origin 已是规范化小写形式，先精确命中可免去绝大多数请求的 URL 构造开销
    if (!trustedOrigins.has(originHeader) && !trustedOrigins.has(normalizeOrigin(originHeader))) {
      return false
    }
    return true
  }

  if (normalizedSecFetchSite === 'same-origin') {
    return true
  }

  // 缺失 Origin 时若携带 Referer，则校验 Referer 的 Origin 必须在可信白名单内
  const referer = request.headers.referer
  if (typeof referer === 'string' && referer.length > 0) {
    return trustedOrigins.has(normalizeOrigin(referer))
  }

  // Origin / Referer / Sec-Fetch-Site 全部缺失或均不可信：fail-closed，禁止 Cookie 请求跨站写入
  return false
}

/**
 * 作用域 3a（`/api/rpc/{admin,client,public}/*`）：oRPC RPC 通道。
 * 原始流透传给 `RPCHandler`（绕过 Fastify bodyLimit，由 `RequestLimitHandlerPlugin` 补回上限），
 * Cookie 域对非 GET 请求强校验 Origin / Sec-Fetch-Site 与 GET CSRF 插件。
 */
export async function rpcPlugin(app: FastifyInstance, options: RpcPluginOptions): Promise<void> {
  registerRawBodyParser(app)

  const trustedOrigins = new Set([
    normalizeOrigin(options.env.ADMIN_ORIGIN),
    normalizeOrigin(options.env.APP_PUBLIC_URL),
  ])

  const handler = new RPCHandler<OrpcHandlerContext<never>>(
    { ...options.routers },
    {
      errorStatuses: ORPC_ERROR_STATUS_MAP,
      // 保持 RPC 同步结果的标准信封状态，仅对契约声明的异步受理返回 202。
      outputStatus: (_output, procedure) =>
        getOpenAPIMeta(procedure)?.successStatus === 202 ? 202 : 200,
      clientInterceptors: [
        createAccessMetaInterceptor('rpc'),
        ...devInputInterceptors(options.env),
      ],
      plugins: [
        new RequestLimitHandlerPlugin({
          maxBodySize: options.maxBodySize,
        }),
        new GetMethodCsrfProtectionHandlerPlugin(),
      ],
    },
  )

  const baseContext = options.baseContext ?? (await options.effectRuntime.context())

  const contextDeps = {
    auth: options.auth,
    ...(options.getWideEvent !== undefined ? { getWideEvent: options.getWideEvent } : {}),
  }

  app.all('/api/rpc/*', async (request, reply) => {
    const traceId = getReplyTraceId(reply)
    // 从 `/api/rpc/<scope>` 解析首段作用域（去除 query string）；未知作用域交由 handler 正常 404
    const pathname = request.url.split('?')[0] ?? ''
    const scopeSegment = pathname.split('/')[3] ?? ''
    const authMode: AuthMode = isContractScope(scopeSegment)
      ? SCOPE_DEFINITIONS[scopeSegment].rpcAuthMode
      : 'public'

    if (authMode === 'cookie' && !isCookieCsrfAllowed(request, trustedOrigins)) {
      return sendHttpError(reply, {
        code: 'FORBIDDEN',
        message: '跨站请求被 CSRF 安全策略拒绝',
        traceId,
      })
    }

    const context = createOrpcRequestContextFromBase(
      baseContext,
      request,
      authMode,
      traceId,
      contextDeps,
      (cookies) => {
        reply.header('set-cookie', cookies)
      },
    )
    const { matched } = await handler.handle(request, reply, { prefix: '/api/rpc', context })

    if (!matched) {
      return sendHttpError(reply, {
        code: 'NOT_FOUND',
        message: formatErrorMessage('NOT_FOUND', { resource: '接口' }),
        traceId,
      })
    }
  })
}
