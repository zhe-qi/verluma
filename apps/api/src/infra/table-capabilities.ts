import { Context, Effect, Layer } from 'effect'

import { appError } from '#shared/errors'

import { tableComponents } from '../composition/table-components.gen.ts'
import { type AppEnv, EnvService } from './env.ts'
import { RedisService } from './redis.layer.ts'
import type { TablePool, CsvOptions } from './table-components.ts'
import { deploymentBudget, type TransferPolicy } from './transfer-policy.ts'

function csvOptions(policy: TransferPolicy, signal: AbortSignal, maxBytes: number): CsvOptions {
  const { maxRows, maxCells, maxColumns, maxRecordBytes, maxFieldBytes, timeoutMs } = policy
  return {
    signal,
    timeoutMs,
    limits: {
      maxBytes,
      maxCells,
      maxColumns,
      maxRecordBytes,
      maxFieldBytes,
      ...(maxRows ? { maxRows } : {}),
    },
    batch: { maxRows: 512, targetBytes: 512 * 1024, maxInFlightBytes: 8 * 1024 * 1024 },
  }
}

type Format = 'csv' | 'xlsx'
const heartbeat = 'transfers:formats:v3'
interface TransferRuntime {
  pool?: TablePool
  templates: Map<string, Uint8Array>
  formats: readonly Format[]
}

export class CsvService extends Context.Service<CsvService, TransferRuntime>()(
  '@verluma/api/CsvService',
) {
  static live(role: AppEnv['APP_ROLE']) {
    return Layer.effect(
      CsvService,
      Effect.gen(function* () {
        const state: TransferRuntime = { templates: new Map(), formats: [] }
        const config = deploymentBudget()
        if (!config) {
          return state
        }
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            state.templates.clear()
            await state.pool?.close()
          }),
        )
        const redis = role === 'all' ? undefined : yield* Effect.serviceOption(RedisService)
        const refresh = Effect.gen(function* () {
          const formats: Format[] = []
          const { csv, xlsx } = tableComponents
          if (csv && !state.pool) {
            state.pool = yield* Effect.tryPromise(() => csv.open(config.maxProcesses)).pipe(
              Effect.catch(() =>
                Effect.logWarning('CSV 组件加载失败，请检查 WASM 和 Worker').pipe(
                  Effect.as(undefined),
                ),
              ),
            )
          }
          if (state.pool) {
            formats.push('csv')
          }
          if (xlsx) {
            const check = yield* Effect.tryPromise((signal) => xlsx.check(signal)).pipe(
              Effect.result,
            )
            if (check._tag === 'Success') {
              formats.push('xlsx')
            } else {
              yield* Effect.logWarning('XLSX 组件自检失败，请检查 Excelize 二进制和协议版本')
            }
          }
          // 使用同一部署的短时心跳。缓存访问在独立 Fiber 中，业务锁内仅取最近一次交集。
          if (role === 'api') {
            const advertised =
              redis?._tag === 'Some'
                ? yield* redis.value.get(heartbeat).pipe(Effect.catch(() => Effect.succeed(null)))
                : null
            state.formats = formats.filter((format) => advertised?.split(',').includes(format))
          } else {
            state.formats = formats
            if (redis?._tag === 'Some') {
              yield* redis.value
                .set(heartbeat, formats.join(','), 15)
                .pipe(Effect.catch(() => Effect.logWarning('表格执行能力心跳不可用')))
            }
          }
        })
        yield* refresh
        if (role !== 'all' || (yield* Effect.serviceOption(EnvService))._tag === 'Some') {
          yield* Effect.forkScoped(
            Effect.forever(Effect.sleep('5 seconds').pipe(Effect.andThen(refresh))),
          )
        }
        return state
      }),
    )
  }
  static readonly layer = CsvService.live('all')
}

export const transferFormats: Effect.Effect<readonly Format[]> = Effect.map(
  Effect.serviceOption(CsvService),
  (service) => (service._tag === 'Some' ? service.value.formats : []),
)

export function requireTransferFormat(format: Format) {
  return Effect.flatMap(transferFormats, (formats) =>
    formats.includes(format)
      ? Effect.void
      : appError('UNPROCESSABLE_ENTITY', { reason: '当前执行端暂不支持该文件格式，请刷新后重试' }),
  )
}

function requirePool(service: CsvService['Service']) {
  if (!service.pool) {
    throw new Error('缺少 CSV 处理预算')
  }
  return service.pool
}
export function readCsvSource(
  service: CsvService['Service'],
  source: AsyncIterable<Uint8Array>,
  policy: TransferPolicy,
  signal: AbortSignal,
) {
  const options = csvOptions(policy, signal, policy.maxInputBytes)
  return requirePool(service).readCsv(source, options)
}
export function encodeCsvSource(
  service: CsvService['Service'],
  headers: readonly string[],
  rows: AsyncIterable<readonly string[]>,
  policy: TransferPolicy,
  signal: AbortSignal,
) {
  const options = csvOptions(policy, signal, policy.maxOutputBytes)
  return requirePool(service).writeCsv(headers, rows, options)
}
