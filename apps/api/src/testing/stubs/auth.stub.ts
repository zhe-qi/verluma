import { Effect, Layer } from 'effect'

import {
  AuthService,
  hasBetterAuthCredential,
  stripCookieHeader,
  type AuthSessionRecord,
} from '#infra/auth.layer'
import type { AppError } from '#shared/errors'

/** 对称测试 Stub Layer：支持自定义 Cookie/Bearer 会话夹具及多条 Set-Cookie 透传验证 */
export function authLayerStub(config?: {
  readonly sessionsByCookie?: Readonly<Record<string, AuthSessionRecord>>
  readonly sessionsByBearer?: Readonly<Record<string, AuthSessionRecord>>
  readonly verifyMcpToken?: (token: string) => Promise<unknown>
  readonly handler?: (request: Request) => Promise<Response>
}) {
  const cookieSessions = config?.sessionsByCookie ?? {}
  const bearerSessions = config?.sessionsByBearer ?? {}

  const resolveSession = (headers: Headers): Effect.Effect<AuthSessionRecord | null, AppError> =>
    Effect.sync(() => {
      const authHeader = headers.get('authorization')
      if (authHeader?.toLowerCase().startsWith('bearer ')) {
        const token = authHeader.slice(7).trim()
        return bearerSessions[token] ?? null
      }

      const cookieHeader = headers.get('cookie')
      if (cookieHeader) {
        for (const [token, session] of Object.entries(cookieSessions)) {
          if (cookieHeader.includes(token)) {
            return session
          }
        }
      }
      return null
    })

  const defaultHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/ok')) {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.pathname.endsWith('/open-api/generate-schema') && request.method === 'GET') {
      return new Response(
        JSON.stringify({
          openapi: '3.1.0',
          info: {
            title: 'Verluma 认证服务（Better Auth）',
            description: 'Better Auth 认证服务 OpenAPI 3.1 快照（测试 Stub）',
            version: '1.0.0',
          },
          paths: {
            '/sign-in/username': { post: { summary: '用户名密码登录' } },
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    if (url.pathname.endsWith('/sign-in/username') && request.method === 'POST') {
      const headers = new Headers({ 'content-type': 'application/json' })
      headers.append(
        'set-cookie',
        'better-auth.session_token=stub-session-1; Path=/; HttpOnly; SameSite=Lax',
      )
      headers.append('set-cookie', 'verluma.csrf=stub-csrf-1; Path=/; SameSite=Lax')
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
    }
    return new Response(JSON.stringify({ error: 'Not Found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  }

  return Layer.succeed(
    AuthService,
    AuthService.of({
      ...(config?.verifyMcpToken && { verifyMcpToken: config.verifyMcpToken }),
      handler: config?.handler ?? defaultHandler,
      getSession: resolveSession,
      getSessionBearerOnly: (headers) => resolveSession(stripCookieHeader(headers)),
      hasCredential: hasBetterAuthCredential,
    }),
  )
}
