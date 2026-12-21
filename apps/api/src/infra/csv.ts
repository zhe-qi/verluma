import { Context, Effect, Layer } from 'effect'

import { createCsvPool, type CsvPool, type CsvOptions } from '@verluma/csv'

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

export class CsvService extends Context.Service<
  CsvService,
  { pool: CsvPool | undefined; templates: Map<string, Uint8Array> }
>()('@verluma/api/CsvService') {
  static readonly layer = Layer.effect(
    CsvService,
    Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const config = deploymentBudget()
          const pool = config
            ? await createCsvPool({
                size: config.maxProcesses,
                maxQueue: config.maxProcesses,
                queueTimeoutMs: 2000,
                shutdownTimeoutMs: 5000,
              })
            : undefined
          return CsvService.of({ pool, templates: new Map() })
        },
        catch: () => new Error('文件处理配置或 CSV 产物无效，请核对部署并构建 @verluma/csv'),
      }),
      (service) =>
        Effect.promise(async () => {
          service.templates.clear()
          await service.pool?.close()
        }),
    ),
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
