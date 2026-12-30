import { Clock, Context, Effect, Exit } from 'effect'
import type { FastifyInstance } from 'fastify'

import { enqueueEnterpriseEvent } from '#features/enterprise-identity/notifications'
import { eventSource } from '#features/enterprise-identity/service'
import { loadEnterpriseConfig } from '#infra/enterprise-identity/config'
import { verifyEnterpriseEvent } from '#infra/enterprise-identity/events'
import type { AppRouterServices } from '#shared/module-manifest'
import { CurrentTenant } from '#shared/tenant'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import type { ModuleHttpPlugin } from '../app.ts'

type Options = Pick<
  Parameters<ModuleHttpPlugin>[1],
  'env' | 'baseContext' | 'shutdownSignal' | 'maxBodySize'
>

export async function enterpriseEventPlugin(app: FastifyInstance, options: Options) {
  const { env } = options
  if (
    !hasDepartmentScope ||
    !env.ENTERPRISE_SYNC_CONFIG_FILE ||
    !env.ENTERPRISE_GRANT_TTL_SECONDS ||
    !env.ENTERPRISE_EXPANSION_THRESHOLD
  ) {
    return
  }
  const { tenantId, callbacks, keyring } = await Effect.runPromise(
    loadEnterpriseConfig(env.ENTERPRISE_SYNC_CONFIG_FILE),
  )
  if (!tenantId || !callbacks.length) {
    return
  }
  const registered = new Map(callbacks.map((entry) => [entry.connectorId, entry]))
  const context = Context.add(
    Context.makeUnsafe<AppRouterServices>(options.baseContext.mapUnsafe),
    CurrentTenant,
    { tenantId },
  )
  const run = Effect.runPromiseExitWith(context)
  const closing = new AbortController()
  app.addHook('preClose', async () => closing.abort())
  // 仅在此插件的作用域保留原始字节，不让 JSON 解析器改变签名内容。
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  app.route<{ Params: { id: string }; Querystring: Record<string, unknown>; Body: Buffer }>({
    method: ['GET', 'POST'],
    url: '/api/enterprise/events/:id',
    bodyLimit: Math.min(options.maxBodySize, 512 * 1024),
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    async handler(request, reply) {
      reply.header('Cache-Control', 'no-store')
      const config = registered.get(request.params.id)
      if (!config || (request.method === 'GET' && config.mode !== 'wecom_sync')) {
        return reply.code(404).send()
      }
      const disconnected = new AbortController()
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) {
          disconnected.abort()
        }
      })
      const signal = AbortSignal.any([
        closing.signal,
        disconnected.signal,
        AbortSignal.timeout(2500),
        ...(options.shutdownSignal ? [options.shutdownSignal] : []),
      ])
      const result = await run(
        Effect.gen(function* () {
          const { app: source, credentials } = yield* eventSource(config.connectorId, keyring)
          const verified = verifyEnterpriseEvent(
            config,
            source,
            credentials,
            {
              method: request.method,
              headers: request.headers,
              query: request.query,
              body: request.body,
            },
            yield* Clock.currentTimeMillis,
          )
          if (!verified) {
            return { code: 403 }
          }
          if (verified.eventId) {
            // 只等摘要持久化。反查由 Worker 受理，不占用平台回调的响应时限。
            yield* enqueueEnterpriseEvent(
              config.connectorId,
              source.platform,
              'callback',
              verified.eventId,
            )
          }
          return { code: 200, body: verified.response }
        }),
        { signal },
      )
      if (signal.aborted || Exit.isFailure(result)) {
        return reply.code(503).send()
      }
      return reply.code(result.value.code).send(result.value.body)
    },
  })
}
