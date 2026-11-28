import { Clock, Context, Effect } from 'effect'
import { type FastifyInstance, type FastifyRequest } from 'fastify'

import {
  CurrentWideEvent,
  type HealthRegistryShape,
  type ReadinessReport,
  type WideEventCollector,
} from '@verluma/runtime'

const READINESS_TTL_NANOS = 2_000_000_000n

export interface HealthPluginOptions {
  readonly health: HealthRegistryShape
  readonly baseContext: Context.Context<never>
  readonly getWideEvent: (request: FastifyRequest) => WideEventCollector | undefined
}

/**
 * 作用域 1（`/healthz` & `/readyz`）：独立封装，零鉴权与零业务依赖。
 * `/healthz` 严禁触碰 DB/Redis（显式豁免全局限流）；`/readyz` 优先响应 `draining -> 503`。
 */
export async function healthPlugin(
  app: FastifyInstance,
  options: HealthPluginOptions,
): Promise<void> {
  const { health, baseContext } = options
  const clock = Context.get(baseContext, Clock.Clock)
  let cached: { readonly report: ReadinessReport; readonly expiresAt: bigint } | undefined
  let inFlight: Promise<ReadinessReport> | undefined

  function readReport() {
    if (cached && cached.expiresAt > clock.monotonicTimeNanosUnsafe()) {
      return Promise.resolve(cached.report)
    }
    // 所有并发请求共用进程级探针，单个客户端断开不取消其他请求的探测。
    inFlight ??= Effect.runPromiseWith(baseContext)(health.readiness())
      .then((report) => {
        cached = { report, expiresAt: clock.monotonicTimeNanosUnsafe() + READINESS_TTL_NANOS }
        return report
      })
      .finally(() => {
        inFlight = undefined
      })
    return inFlight
  }

  function runForRequest(request: FastifyRequest) {
    return Effect.runPromiseWith(
      Context.add(baseContext, CurrentWideEvent, options.getWideEvent(request)),
    )
  }

  app.get('/healthz', { config: { rateLimit: false } }, async (request, reply) => {
    const report = await runForRequest(request)(health.liveness, { signal: request.signal })
    return reply.code(200).send(report)
  })

  app.get('/readyz', { config: { rateLimit: false } }, async (request, reply) => {
    const run = runForRequest(request)
    reply.header('cache-control', 'no-store')
    if (await run(health.isDraining, { signal: request.signal })) {
      return reply.code(503).send({ status: 'draining' })
    }
    const report = await readReport()
    if (await run(health.isDraining, { signal: request.signal })) {
      return reply.code(503).send({ status: 'draining' })
    }
    return reply.code(report.httpStatus).send({ status: report.status })
  })
}
