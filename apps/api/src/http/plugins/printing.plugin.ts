import process from 'node:process'

import { Clock, Context, Effect, Exit, Option } from 'effect'
import type { FastifyInstance } from 'fastify'

import { renderDictItemsPdf } from '#features/printing/service'
import { AuditService } from '#infra/audit.layer'
import type { AppEnv } from '#infra/env'
import { parseSessionExpiry } from '#infra/session-expiry'
import { authorizeAction } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import type { AppRouterServices } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext, type RequestContext } from '#shared/request-context'
import { requiresTwoFactor } from '#shared/two-factor-policy'
import { DictItemsPdfInputSchema } from '@verluma/contract'
import { CurrentWideEvent } from '@verluma/runtime'
import { createTypstCompiler, TypstError, type TypstCompiler } from '@verluma/typst'

import type { ModuleHttpPlugin } from '../app.ts'
import { toWebHeaders } from '../context.ts'
import { getReplyTraceId, normalizeOrigin, sendHttpError } from '../utils.ts'
import { isCookieCsrfAllowed } from './rpc.plugin.ts'

type PrintingOptions = Pick<
  Parameters<ModuleHttpPlugin>[1],
  'auth' | 'baseContext' | 'shutdownSignal' | 'getWideEvent' | 'maxBodySize'
> & {
  compiler?: TypstCompiler
  env: Pick<AppEnv, 'ADMIN_ORIGIN' | 'APP_PUBLIC_URL' | 'AUTH_2FA_POLICY' | 'AUTH_2FA_ROLES'>
}

export async function printingPlugin(app: FastifyInstance, options: PrintingOptions) {
  const { env, auth, compiler = createTypstCompiler() } = options
  const origins = new Set([env.ADMIN_ORIGIN, env.APP_PUBLIC_URL].map(normalizeOrigin))
  const closing = new AbortController()
  app.addHook('preClose', async () => {
    closing.abort()
    await compiler.close()
  })

  app.post(
    '/api/admin/printing/dict-items/pdf',
    {
      bodyLimit: Math.min(1024, options.maxBodySize),
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store')
      if (!isCookieCsrfAllowed(request, origins)) {
        return sendHttpError(reply, { code: 'FORBIDDEN', message: '请求来源校验失败' })
      }
      if (
        !request.headers.cookie?.trim() ||
        auth.hasCredential?.(request.headers, 'cookie') === false
      ) {
        return sendHttpError(reply, { code: 'UNAUTHORIZED' })
      }

      const traceId = getReplyTraceId(reply)
      const headers = toWebHeaders(request)
      headers.delete('authorization')
      const wide = options.getWideEvent(request)
      const base = Context.add(
        Context.makeUnsafe<AppRouterServices>(options.baseContext.mapUnsafe),
        CurrentWideEvent,
        wide,
      )
      // 进入处理器前 JSON 已读完。正常 POST 也会关闭请求读端，以响应连接断开为准。
      const disconnected = new AbortController()
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) {
          disconnected.abort()
        }
      })
      if (reply.raw.destroyed) {
        disconnected.abort()
      }
      const signal = AbortSignal.any([
        disconnected.signal,
        closing.signal,
        ...(options.shutdownSignal ? [options.shutdownSignal] : []),
      ])

      const authorize = Effect.fnUntraced(function* (previous?: RequestContext) {
        const session = yield* auth.getSession(
          headers,
          previous
            ? undefined
            : (cookies) => {
                reply.header('set-cookie', cookies)
              },
        )
        const now = yield* Clock.currentTimeMillis
        if (
          !session ||
          (parseSessionExpiry(session.expiresAt)?.epochMilliseconds ?? 0) <= now ||
          (session.deviceGrantExpiresAt !== undefined && session.deviceGrantExpiresAt <= now) ||
          (previous &&
            (session.sessionId !== previous.sessionId || session.userId !== previous.user?.id))
        ) {
          return yield* appError('UNAUTHORIZED')
        }
        wide?.set({ userId: session.userId })
        const user = yield* loadPrincipalFromDb(session.userId, true)
        if (!user) {
          return yield* appError('UNAUTHORIZED')
        }
        if (user.isDisabled) {
          return yield* appError('ACCOUNT_DISABLED')
        }
        if (user.mustChangePassword) {
          return yield* appError('PASSWORD_CHANGE_REQUIRED')
        }
        if (!user.twoFactorEnabled && requiresTwoFactor(user, env)) {
          return yield* appError('TWO_FACTOR_REQUIRED')
        }
        const context: RequestContext = {
          traceId,
          ipAddress: (request.ip as string | undefined) ?? null,
          userAgent: request.headers['user-agent'] ?? null,
          authMode: 'cookie',
          sessionId: session.sessionId,
          user,
        }
        const actor = yield* authorizeAction('dict:read').pipe(
          Effect.provideService(CurrentRequestContext, context),
        )
        wide?.set({ departmentId: actor.departmentId ?? undefined })
        return { context, actor }
      })

      const result = await Effect.runPromiseExitWith(base)(
        Effect.gen(function* () {
          const { context, actor } = yield* authorize()
          if (
            process.env['NODE_ENV'] === 'development' &&
            ['1', 'true'].includes(process.env['VERLUMA_DEV_LITE'] ?? '')
          ) {
            return yield* Effect.fail(new TypstError('UNAVAILABLE'))
          }
          const parsed = DictItemsPdfInputSchema.safeParse(request.body)
          if (!parsed.success) {
            return yield* appError('VALIDATION_ERROR')
          }
          const { dictTypeId } = parsed.data
          const { pdf, metadata } = yield* renderDictItemsPdf(dictTypeId, compiler).pipe(
            Effect.provideService(CurrentRequestContext, context),
            Effect.provideService(CurrentActor, actor),
          )
          // 排队、编译期间会话或角色可能已失效，交付前重新核验。
          const current = yield* authorize(context)
          const audit = yield* AuditService
          yield* audit
            .record('dict_type', {
              action: 'printing:dict-items',
              resourceId: dictTypeId,
              afterSnapshot: { ...metadata, bytes: pdf.length },
            })
            .pipe(Effect.provideService(CurrentRequestContext, current.context))
          return pdf
        }),
        { signal },
      )
      if (disconnected.signal.aborted) {
        return
      }
      if (signal.aborted) {
        return sendHttpError(reply, { code: 'SERVICE_UNAVAILABLE' })
      }
      if (Exit.isFailure(result)) {
        const error = Option.getOrUndefined(Exit.findErrorOption(result))
        if (error instanceof TypstError) {
          wide?.recordError({ errorTag: 'TypstError', errorCode: error.code })
          if (error.code === 'LIMIT_EXCEEDED') {
            return sendHttpError(reply, {
              code: 'UNPROCESSABLE_ENTITY',
              message: '文档超过打印容量限制',
            })
          }
          if (error.code === 'TIMEOUT') {
            return sendHttpError(reply, { code: 'GATEWAY_TIMEOUT', message: '生成 PDF 超时' })
          }
          return sendHttpError(reply, {
            code: 'SERVICE_UNAVAILABLE',
            message:
              error.code === 'BUSY' ? '打印队列已满，请稍后重试' : '打印暂不可用，请稍后重试',
          })
        }
        wide?.recordError({
          errorTag: 'PrintingError',
          errorCode: error?.code ?? 'INTERNAL_SERVER_ERROR',
        })
        if (!error || error.status >= 500) {
          return sendHttpError(reply, { code: 'SERVICE_UNAVAILABLE' })
        }
        return sendHttpError(reply, { code: error.code, message: error.message })
      }

      return reply
        .type('application/pdf')
        .header('Content-Disposition', 'inline; filename="dict-items.pdf"')
        .header('X-Content-Type-Options', 'nosniff')
        .send(result.value)
    },
  )
}
