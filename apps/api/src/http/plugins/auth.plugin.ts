import { Clock, Context, Effect, Option } from 'effect'
import { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'

import { readAvatar } from '#features/auth/service'
import { type AuthServiceShape } from '#infra/auth.layer'
import { CaptchaService, type CaptchaServiceShape } from '#infra/captcha.layer'
import { parseSessionExpiry } from '#infra/session-expiry'
import type { AppRouterServices } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { wideEventContext, type EffectRuntimeLike, type WideEventCollector } from '@verluma/runtime'

import { toWebHeaders } from '../context.ts'
import { getReplyTraceId, sendHttpError } from '../utils.ts'

/** 请求体正常读完也会触发 IncomingMessage.close，认证操作应随未完成响应的断连取消。 */
function authRequestSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  if (reply.raw.destroyed) {
    controller.abort()
  } else {
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) {
        controller.abort()
      }
    })
  }
  return controller.signal
}

export interface AuthPluginOptions {
  readonly auth: AuthServiceShape
  readonly publicUrl: string
  readonly effectRuntime?: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
}

const SKIPPED_PROXY_HEADERS = new Set(['set-cookie', 'content-length', 'transfer-encoding'])

const CAPTCHA_RATE_LIMIT = {
  rateLimit: {
    max: 30,
    timeWindow: '1 minute',
  },
} as const

interface ResolvedCaptcha {
  readonly service: CaptchaServiceShape
  readonly effectContext: Context.Context<never>
}

/**
 * 从预解析的 Effect Runtime 上下文装配单请求 Captcha 执行上下文（未注册时返回 null，走 stub 提示）。
 */
function resolveCaptchaFromBase(
  baseContext: Context.Context<never> | undefined,
  captchaService: CaptchaServiceShape | undefined,
  getWideEvent: AuthPluginOptions['getWideEvent'],
  request: FastifyRequest,
): ResolvedCaptcha | null {
  if (!baseContext || !captchaService) {
    return null
  }
  const wideEvent = getWideEvent?.(request)
  const effectContext = wideEvent ? wideEventContext(baseContext, wideEvent) : baseContext
  return { service: captchaService, effectContext }
}

/** 读取人机验证场景（默认 `admin-login`，限制长度防止污染日志） */
function readCaptchaScene(request: FastifyRequest): string {
  const query = request.query as { readonly scene?: unknown } | undefined
  return typeof query?.scene === 'string' && query.scene.trim().length > 0
    ? query.scene.trim().slice(0, 64)
    : 'admin-login'
}

/** 兼容 `@cap.js/widget` 原始 JSON 请求体与 Fastify 已解析对象两种形态 */
function parseCaptchaJsonBody(body: unknown): Record<string, unknown> | null {
  if (Buffer.isBuffer(body)) {
    try {
      const parsed: unknown = JSON.parse(body.toString('utf8'))
      return typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null
}
export async function authPlugin(app: FastifyInstance, options: AuthPluginOptions): Promise<void> {
  const baseContext =
    options.baseContext ??
    (options.effectRuntime ? await options.effectRuntime.context() : undefined)
  const captchaService = baseContext
    ? Option.getOrUndefined(Context.getOption(baseContext, CaptchaService))
    : undefined
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body)
  })

  // 私有桶不对外开放。本人或有权查看该用户的登录成员可以读取当前头像，旧 URL 在更换后立即失效。
  app.get<{ Params: { owner: string; id: string } }>(
    '/api/avatars/:owner/:id',
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store')
      if (
        !baseContext ||
        !request.headers.cookie ||
        options.auth.hasCredential?.(request.headers, 'cookie') === false
      ) {
        return sendHttpError(reply, { code: 'UNAUTHORIZED' })
      }
      const headers = toWebHeaders(request)
      headers.delete('authorization')
      const run = Effect.runPromiseWith(
        Context.makeUnsafe<AppRouterServices>(baseContext.mapUnsafe),
      )
      const signal = authRequestSignal(reply)
      const result = await run(Effect.result(options.auth.getSession(headers)), { signal })
      if (result._tag === 'Failure') {
        return sendHttpError(reply, {
          code: 'SERVICE_UNAVAILABLE',
          message: '身份校验服务暂不可用',
        })
      }
      const session = result.success
      const now = Context.get(baseContext, Clock.Clock).currentTimeMillisUnsafe()
      if (
        !session ||
        (parseSessionExpiry(session.expiresAt)?.epochMilliseconds ?? 0) <= now ||
        (session.deviceGrantExpiresAt ?? Infinity) <= now
      ) {
        return sendHttpError(reply, { code: 'UNAUTHORIZED' })
      }
      const { owner, id } = request.params
      if (!z.uuid().safeParse(owner).success || !z.uuid().safeParse(id).success) {
        return reply.code(404).send()
      }
      const body = await run(
        Effect.result(
          Effect.gen(function* () {
            const user = yield* loadPrincipalFromDb(session.userId, true)
            if (!user || user.isDisabled) {
              return null
            }
            return yield* readAvatar(owner, 'avatars/' + owner + '/' + id).pipe(
              Effect.provideService(CurrentActor, user),
              Effect.provideService(CurrentRequestContext, {
                traceId: getReplyTraceId(reply) || request.id,
                ipAddress: request.ip,
                userAgent: request.headers['user-agent'] ?? null,
                authMode: 'cookie',
                sessionId: session.sessionId,
                user,
              }),
            )
          }),
        ),
        { signal },
      )
      if (body._tag === 'Failure') {
        if (
          ['FORBIDDEN', 'DATA_SCOPE_DENIED', 'ACCOUNT_DISABLED', 'UNAUTHORIZED'].includes(
            body.failure.code,
          )
        ) {
          return reply.code(404).send()
        }
        return sendHttpError(reply, { code: 'SERVICE_UNAVAILABLE', message: '头像存储暂不可用' })
      }
      if (!body.success) {
        return reply.code(404).send()
      }
      return reply.type('image/webp').send(Buffer.from(body.success))
    },
  )

  // 前端登录前探测当前人机验证 provider（stub 直接放行，cap 改走 widget 标准 POST 端点）
  app.get(
    '/api/auth/captcha/challenge',
    { config: CAPTCHA_RATE_LIMIT },
    async (_request, reply) => {
      return reply.code(200).send({ provider: captchaService?.provider ?? 'stub' })
    },
  )

  // `@cap.js/widget` 标准挑战端点：POST 返回官方 `{ challenge, token, expires }`
  app.post(
    '/api/auth/captcha/challenge',
    { config: CAPTCHA_RATE_LIMIT },
    async (request, reply) => {
      const resolved = resolveCaptchaFromBase(
        baseContext,
        captchaService,
        options.getWideEvent,
        request,
      )
      if (!resolved) {
        return reply.code(200).send({ provider: 'stub' })
      }
      const challenge = await Effect.runPromiseWith(resolved.effectContext)(
        resolved.service.createChallenge(readCaptchaScene(request)),
        { signal: authRequestSignal(reply) },
      )
      return reply.code(200).send(challenge)
    },
  )

  // `@cap.js/widget` 标准兑换端点：求解结果换取一次性验证 token
  app.post('/api/auth/captcha/redeem', { config: CAPTCHA_RATE_LIMIT }, async (request, reply) => {
    const parsed = parseCaptchaJsonBody(request.body)
    const token = typeof parsed?.token === 'string' ? parsed.token : ''
    const rawSolutions = parsed?.solutions
    const solutions = Array.isArray(rawSolutions)
      ? rawSolutions.filter((value): value is number => typeof value === 'number')
      : []
    if (token.length === 0 || solutions.length === 0) {
      return reply.code(200).send({ success: false, message: '人机验证参数无效' })
    }
    const resolved = resolveCaptchaFromBase(
      baseContext,
      captchaService,
      options.getWideEvent,
      request,
    )
    if (!resolved) {
      return reply.code(200).send({ success: false, message: '人机验证未启用' })
    }
    const result = await Effect.runPromiseWith(resolved.effectContext)(
      resolved.service.redeemChallenge({ token, solutions }),
      { signal: authRequestSignal(reply) },
    )
    return reply.code(200).send(result)
  })

  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = options.publicUrl.replace(/\/$/, '')
    const url = new URL(request.url, origin)
    const headers = toWebHeaders(request)
    headers.set('x-trace-id', getReplyTraceId(reply) || request.id)
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    const rawBody =
      hasBody && Buffer.isBuffer(request.body) && request.body.length > 0
        ? new Uint8Array(request.body)
        : undefined

    const webRequest = new Request(url, {
      method: request.method,
      headers,
      signal: authRequestSignal(reply),
      ...(rawBody !== undefined ? { body: rawBody } : {}),
    })

    const wideEvent = options.getWideEvent?.(request)
    const effectContext = wideEvent
      ? wideEventContext(baseContext ?? Context.empty(), wideEvent)
      : baseContext
    const response = await options.auth.handler(webRequest, effectContext)

    // 显式使用 getSetCookie() 保留全部 Set-Cookie 头，防止多 Cookie 被错误合并，同时跳过长度/分块头避免重编码不一致
    const setCookies = response.headers.getSetCookie()
    response.headers.forEach((value, key) => {
      if (SKIPPED_PROXY_HEADERS.has(key.toLowerCase())) {
        return
      }
      reply.header(key, value)
    })
    if (setCookies.length > 0) {
      reply.header('set-cookie', setCookies)
    }

    const payload = Buffer.from(await response.arrayBuffer())
    return reply.code(response.status).send(payload)
  }
  // 保留公开地址的完整路径，由同一认证实例生成元数据。公开发现走网关默认限流。
  for (const path of options.auth.discoveryPaths ?? []) {
    app.get(path, { exposeHeadRoute: true }, handler)
  }
  // 令牌端点保留协议自身的共享限流，不占用同一出口下员工登录的每分钟配额。
  for (const path of options.auth.protocolPaths ?? []) {
    app.post(path, handler)
  }
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    url: '/api/auth/*',
    config: {
      rateLimit: {
        max: 20,
        timeWindow: '1 minute',
      },
    },
    handler,
  })
}
