import { Cause, Clock, Context, Effect, Exit, Layer, Option, Ref, type Scope } from 'effect'

/** 单个就绪探针定义，由各基础设施 Layer 通过 `registerScoped` 自注册 */
export interface HealthProbe {
  readonly name: string
  readonly timeoutMs?: number
  readonly check: Effect.Effect<void, unknown>
}

export interface HealthCheckItem {
  readonly status: 'ok' | 'fail' | 'timeout'
  readonly latencyMs: number
  readonly detail?: string
}

export interface LivenessReport {
  readonly status: 'ok'
  readonly uptimeMs: number
  readonly timestamp: string
}

export interface ReadinessReport {
  readonly status: 'ok' | 'degraded' | 'draining'
  readonly httpStatus: 200 | 503
  readonly checks: Record<string, HealthCheckItem>
  readonly timestamp: string
}

export interface ReadinessOptions {
  /** 单探针默认超时（毫秒），默认 2000ms，防止慢依赖拖死 `/readyz` */
  readonly defaultTimeoutMs?: number
  /** 探针并行度上限，默认 5，严禁无界并发 */
  readonly concurrency?: number
}

const DEFAULT_PROBE_TIMEOUT_MS = 2_000
const DEFAULT_PROBE_CONCURRENCY = 5

export interface HealthRegistryShape {
  readonly register: (probe: HealthProbe) => Effect.Effect<Effect.Effect<void>>
  readonly registerScoped: (probe: HealthProbe) => Effect.Effect<void, never, Scope.Scope>
  readonly markDraining: Effect.Effect<void>
  readonly isDraining: Effect.Effect<boolean>
  /** `/healthz` 存活探针：严禁触碰 DB/Redis 等外部依赖 */
  readonly liveness: Effect.Effect<LivenessReport>
  /** `/readyz` 就绪探针：优先检查 `draining`，否则以有界并发 + 短超时运行已注册探针 */
  readonly readiness: (options?: ReadinessOptions) => Effect.Effect<ReadinessReport>
}

/**
 * 零外部依赖的健康检查注册中心。
 * 各基础设施 Layer（DB / Redis / Hatchet）在 `Layer.effect` 内调用 `registerScoped` 即可完成自动注册与释放。
 */
export class HealthRegistry extends Context.Service<HealthRegistry, HealthRegistryShape>()(
  '@verluma/runtime/HealthRegistry',
) {
  static readonly layer = Layer.effect(
    HealthRegistry,
    Effect.gen(function* () {
      const startedAtMs = yield* Clock.currentTimeMillis
      const drainingRef = yield* Ref.make(false)
      const probesRef = yield* Ref.make<ReadonlyMap<string, HealthProbe>>(new Map())

      const register = Effect.fnUntraced(function* (probe: HealthProbe) {
        yield* Ref.update(probesRef, (current) => {
          const next = new Map(current)
          next.set(probe.name, probe)
          return next
        })

        return Ref.update(probesRef, (current) => {
          const next = new Map(current)
          if (next.get(probe.name) === probe) {
            next.delete(probe.name)
          }
          return next
        })
      })

      const registerScoped = Effect.fnUntraced(function* (probe: HealthProbe) {
        yield* Effect.acquireRelease(register(probe), (unregister) => unregister)
      })

      const markDraining = Ref.set(drainingRef, true)
      const isDraining = Ref.get(drainingRef)

      const liveness = Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        return {
          status: 'ok' as const,
          uptimeMs: Math.max(0, nowMs - startedAtMs),
          timestamp: Temporal.Instant.fromEpochMilliseconds(nowMs).toString(),
        }
      })

      const runSingleProbe = Effect.fnUntraced(function* (
        probe: HealthProbe,
        defaultTimeoutMs: number,
      ): Effect.fn.Return<readonly [string, HealthCheckItem]> {
        const startMs = yield* Clock.currentTimeMillis
        const timeoutMs = probe.timeoutMs ?? defaultTimeoutMs
        const exit = yield* Effect.exit(Effect.timeoutOption(probe.check, timeoutMs))
        const endMs = yield* Clock.currentTimeMillis
        const latencyMs = Math.max(0, endMs - startMs)

        if (Exit.isFailure(exit)) {
          // 外部 Fiber 中断必须原样向上传播，不得吞并伪装为探针失败
          if (Cause.hasInterruptsOnly(exit.cause)) {
            return yield* Effect.interrupt
          }
          // `/readyz` 为未鉴权端点，对外仅输出脱敏摘要，严禁泄露 Cause.pretty 完整堆栈与内网连接串
          return [
            probe.name,
            {
              status: 'fail',
              latencyMs,
              detail: '依赖健康检查失败',
            },
          ] as const
        }

        if (Option.isNone(exit.value)) {
          return [
            probe.name,
            {
              status: 'timeout',
              latencyMs,
              detail: `探针超时（>${timeoutMs}ms）`,
            },
          ] as const
        }

        return [probe.name, { status: 'ok', latencyMs }] as const
      })

      const readiness = Effect.fnUntraced(function* (
        options?: ReadinessOptions,
      ): Effect.fn.Return<ReadinessReport> {
        const nowMs = yield* Clock.currentTimeMillis
        const timestamp = Temporal.Instant.fromEpochMilliseconds(nowMs).toString()

        if (yield* Ref.get(drainingRef)) {
          return {
            status: 'draining',
            httpStatus: 503,
            checks: {},
            timestamp,
          }
        }

        const probes = [...(yield* Ref.get(probesRef)).values()]
        const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
        const concurrency = Math.max(1, options?.concurrency ?? DEFAULT_PROBE_CONCURRENCY)

        const entries = yield* Effect.all(
          probes.map((probe) => runSingleProbe(probe, defaultTimeoutMs)),
          { concurrency },
        )

        const checks: Record<string, HealthCheckItem> = Object.fromEntries(entries)
        const allOk = entries.every(([, item]) => item.status === 'ok')

        return {
          status: allOk ? 'ok' : 'degraded',
          httpStatus: allOk ? 200 : 503,
          checks,
          timestamp,
        }
      })

      return HealthRegistry.of({
        register,
        registerScoped,
        markDraining,
        isDraining,
        liveness,
        readiness,
      })
    }),
  )
}
