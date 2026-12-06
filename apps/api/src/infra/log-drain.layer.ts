import { Cause, Context, Effect, Layer } from 'effect'

import type { SecurityLogEvent, SecurityLogSource } from './security-log-event.ts'

export type { SecurityLogEvent, SecurityLogSource } from './security-log-event.ts'

export interface LogDrainAdapter {
  readonly name: string
  readonly deliver: (events: readonly SecurityLogEvent[]) => Effect.Effect<void, unknown>
}

export function createHttpLogDrainAdapter(options: {
  readonly name?: string
  readonly url: string
  readonly format?: 'json' | 'ndjson'
  readonly bearerToken?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}): LogDrainAdapter {
  const url = URL.parse(options.url)
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('日志外发地址必须是有效的 HTTP 或 HTTPS URL')
  }

  const {
    name = 'http',
    format = 'json',
    bearerToken,
    headers: customHeaders,
    timeoutMs = 5000,
    fetchImpl = fetch,
  } = options

  const deliver = Effect.fnUntraced(function* (events: readonly SecurityLogEvent[]) {
    const deadline = AbortSignal.timeout(timeoutMs)
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const headers = new Headers(customHeaders)
        if (bearerToken !== undefined) {
          headers.set('Authorization', `Bearer ${bearerToken}`)
        }
        headers.set(
          'Content-Type',
          format === 'ndjson' ? 'application/x-ndjson' : 'application/json',
        )
        const body =
          format === 'ndjson'
            ? events.map((event) => `${JSON.stringify(event)}\n`).join('')
            : JSON.stringify({ events })

        const result = await fetchImpl(url.href, {
          method: 'POST',
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.any([signal, deadline]),
        })
        // oxlint-disable-next-line verluma/no-empty-catch -- 响应体可能已因超时关闭，仍以收到的状态码判断投递结果。
        await result.body?.cancel().catch(() => undefined)
        return result
      },
      catch: () =>
        new Error(deadline.aborted ? '日志外发 HTTP 请求超时' : '日志外发 HTTP 请求失败'),
    })

    if (!response.ok) {
      return yield* Effect.fail(new Error(`日志外发收到 HTTP ${response.status}`))
    }
  })

  return { name, deliver }
}

export function createStdoutLogDrainAdapter(options?: {
  readonly name?: string
  readonly writeLine?: (line: string) => void
}): LogDrainAdapter {
  const writeLine = options?.writeLine ?? ((line) => process.stdout.write(`${line}\n`))
  return {
    name: options?.name ?? 'stdout',
    deliver: (events) =>
      Effect.sync(() => {
        for (const event of events) {
          writeLine(JSON.stringify(event))
        }
      }),
  }
}

export interface LogDrainServiceShape {
  readonly enabled: boolean
  readonly emit: (event: SecurityLogEvent) => Effect.Effect<void>
  readonly emitBatch: (events: readonly SecurityLogEvent[]) => Effect.Effect<void>
  readonly source: SecurityLogSource
}

const defaultSource: SecurityLogSource = {
  service: 'verluma-api',
  environment: process.env.NODE_ENV ?? 'development',
}

export class LogDrainService extends Context.Service<LogDrainService, LogDrainServiceShape>()(
  '@verluma/api/LogDrainService',
) {
  static layerLive(options: {
    readonly adapters: readonly LogDrainAdapter[]
    readonly source: SecurityLogSource
  }) {
    const { adapters, source } = options
    if (adapters.length === 0) {
      return LogDrainService.layerNoop(source)
    }

    const emitBatch = (events: readonly SecurityLogEvent[]) => {
      if (events.length === 0) {
        return Effect.void
      }

      return Effect.forEach(
        adapters,
        (adapter) =>
          Effect.suspend(() => adapter.deliver(events)).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `安全日志外发适配器「${adapter.name}」投递失败`,
                Cause.pretty(cause),
              ),
            ),
          ),
        { concurrency: 4, discard: true },
      )
    }

    return Layer.succeed(
      LogDrainService,
      LogDrainService.of({ enabled: true, emit: (event) => emitBatch([event]), emitBatch, source }),
    )
  }

  static layerNoop(source: SecurityLogSource = defaultSource) {
    return Layer.succeed(
      LogDrainService,
      LogDrainService.of({
        enabled: false,
        emit: () => Effect.void,
        emitBatch: () => Effect.void,
        source,
      }),
    )
  }

  static layerStub(captured: SecurityLogEvent[] = [], source: SecurityLogSource = defaultSource) {
    return LogDrainService.layerLive({
      adapters: [
        {
          name: 'stub',
          deliver: (events) =>
            Effect.sync(() => {
              for (const event of events) {
                captured.push(event)
              }
            }),
        },
      ],
      source,
    })
  }
}
