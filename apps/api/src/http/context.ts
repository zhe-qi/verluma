import { Context, Effect, Option } from 'effect'
import { type FastifyInstance, type FastifyRequest } from 'fastify'

import { BETTER_AUTH_CLIENT_IP_HEADER } from '#infra/auth-hooks'
import { type AuthServiceShape } from '#infra/auth.layer'
import { DbService } from '#infra/db.layer'
import { appError, type AppError } from '#shared/errors'
import {
  createOrpcEffectContextFromBase,
  type OrpcHandlerContext,
  type ResolvedIdentity,
} from '#shared/orpc'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { type WideEventCollector } from '@verluma/runtime'

/** 三种认证模式：浏览器 Cookie、非浏览器 Bearer、公开（无会话） */
export type AuthMode = 'cookie' | 'bearer' | 'public'

export interface HttpContextDeps {
  readonly auth: AuthServiceShape
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 将 Fastify 扁平请求头转换为标准 `Headers`（保留重复头，如多条 Cookie 或 Set-Cookie 请求）。
 */
export function toWebHeaders(request: FastifyRequest): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) {
      continue
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item)
      }
    } else {
      headers.set(key, value)
    }
  }
  // 认证端只使用 Fastify 按信任代理配置解析出的地址，覆盖客户端同名请求头。
  headers.set(BETTER_AUTH_CLIENT_IP_HEADER, request.ip)
  return headers
}

/**
 * 移除默认 JSON 解析器，把原始字节流留给 oRPC handler 自行读取。
 * 必须在同一作用域注册任何路由之前调用（Fastify content-type parser 只对当前封装上下文生效）。
 */
export function registerRawBodyParser(app: FastifyInstance): void {
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', (_request, _payload, done) => {
    done(null)
  })
}

/**
 * 同步构造每请求 oRPC 上下文（0 Fiber / 0 Promise / 0 `Headers` 分配），并将身份解析延迟到
 * `createAccessMetaInterceptor` 命中 `access.auth === 'authenticated'` 时与 Cedar RBAC 在同一 Fiber 内求值：
 * - `public` 路由、404 未匹配路由、413 超限体与缺凭证头请求全程不触发 `toWebHeaders` 与 Better Auth；
 * - `bearer` 模式调用 `getSessionBearerOnly` 显式剥离 Cookie，严格只认 Authorization 头（防 CSRF 穿透）；
 * - DB 核验严格 Fail-Closed：缺少 `DbService` 直接失败，查无用户保持 `user = null` 绝不降级。
 */
export function createOrpcRequestContextFromBase(
  baseContext: Context.Context<never>,
  request: FastifyRequest,
  authMode: AuthMode,
  traceId: string,
  deps: HttpContextDeps,
  onCookies?: (cookies: string[]) => void,
): OrpcHandlerContext<never> {
  const wideEvent = deps.getWideEvent?.(request)
  // 公开域直接跳过；受保护域委托给认证适配器的可选 `hasCredential` 快判（未实现时保守回退为 true 交由 getSession* 决定）
  const shouldResolveIdentity =
    authMode !== 'public' && (deps.auth.hasCredential?.(request.headers, authMode) ?? true)
  const resolveIdentity:
    | ((fresh?: boolean) => Effect.Effect<ResolvedIdentity, AppError>)
    | undefined = shouldResolveIdentity
    ? (fresh) =>
        Effect.gen(function* () {
          const webHeaders = toWebHeaders(request)
          const session =
            authMode === 'bearer'
              ? yield* deps.auth.getSessionBearerOnly(webHeaders)
              : yield* deps.auth.getSession(webHeaders, onCookies)

          if (!session) {
            return { sessionId: null, user: null }
          }

          wideEvent?.set({ userId: session.userId })

          // 生产认证路径严格 Fail-Closed：缺少 DbService 立即失败，严禁在无库核验下构造测试替身主体
          const maybeDb = Context.getOption(baseContext, DbService)
          if (Option.isNone(maybeDb)) {
            return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
              why: '运行时缺少 DbService，禁止在无数据库校验下放行已认证会话',
            })
          }
          const principal = yield* loadPrincipalFromDb(session.userId, fresh).pipe(
            Effect.provideService(DbService, maybeDb.value),
          )
          return { sessionId: session.sessionId, user: principal }
        })
    : undefined

  return createOrpcEffectContextFromBase(baseContext, {
    requestContext: {
      traceId,
      // 连接关闭后，Fastify 的 IP getter 可能读不到远端地址。
      ipAddress: (request.ip as string | undefined) ?? null,
      userAgent:
        typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
      authMode,
      ...(authMode === 'cookie' &&
        request.headers.cookie &&
        request.headers.authorization === undefined && { cookieOnly: true }),
      ...(typeof request.headers['x-verluma-step-up'] === 'string' && {
        stepUpProof: request.headers['x-verluma-step-up'],
      }),
      sessionId: null,
      user: null,
    },
    wideEvent,
    resolveIdentity,
  })
}

/**
 * 同步构造无会话的公开上下文（MCP 工具调用 / 文档预览等内部入口使用）。
 */
export function createPublicContextFromBase(
  baseContext: Context.Context<never>,
  traceId: string,
  wideEvent?: WideEventCollector,
): OrpcHandlerContext<never> {
  return createOrpcEffectContextFromBase(baseContext, {
    wideEvent,
    requestContext: {
      traceId,
      ipAddress: null,
      userAgent: null,
      authMode: 'public',
      sessionId: null,
      user: null,
    },
  })
}
