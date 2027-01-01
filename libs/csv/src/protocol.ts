import { CsvError, reasons } from './types.ts'
import type { CsvEvent, CsvOptions, CsvReason } from './types.ts'

export const version = 3
const maxFrame = 8 * 1024 * 1024
export const maxPages = 2048
export type Mode = 'read' | 'write'
export type Policy = Pick<CsvOptions, 'limits' | 'batch' | 'sourcePositions'>
export type Control = { v: number; id: number; seq: number; mode: Mode }
export type Command =
  | { op: 'start'; policy: Policy }
  | { op: 'push'; bytes: Uint8Array<ArrayBuffer> }
  | { op: 'push'; fields: readonly (readonly string[])[]; ordinal: number; frameLength: number }
  | { op: 'pull'; target: number; rows: number }
  | { op: 'finish' }
export type Result =
  | { kind: 'ack' }
  | { kind: 'need' }
  | { kind: 'event'; event: CsvEvent; length: number; ordinal: number }
  | { kind: 'bytes'; bytes: Uint8Array<ArrayBuffer>; ordinal: number }
  | { kind: 'done' }
  | { kind: 'error'; reason: CsvReason; line?: number; column?: number }
export type Request = Control & Command
export type Response = Control & Result
// 先握手 { v: version, kind: 'ready' }，随后一次请求只对应一次响应。
// start/push/finish → ack，pull → need/event/bytes/done。收到 need 才能 push 或 finish。
// 首次 start 后直接 push 或 finish，表头独占序号 0。每个任务 seq 从 1 开始。

export type Session = {
  signal: AbortSignal
  fail(error: CsvError): void
  send(command: Command): Promise<Result>
}

// 服务端仅启用 ESNext 和 Node 类型，在包内限定实际使用的 WebAssembly 接口。
export type WasmModule = object
export const wasmRuntime = (
  globalThis as typeof globalThis & {
    WebAssembly: {
      Instance: new (module: WasmModule) => { exports: Record<string, unknown> }
      Memory: new (descriptor: { initial: number; maximum?: number }) => { buffer: ArrayBuffer }
      Module: {
        imports(module: WasmModule): unknown[]
        exports(module: WasmModule): { name: string; kind: string }[]
      }
      compile(bytes: Uint8Array): Promise<WasmModule>
    }
  }
).WebAssembly

export function failure(reason: CsvReason, line?: number, column?: number): CsvError {
  if (!reasons.includes(reason) || reason === 'PROTOCOL_ERROR') {
    return new CsvError('PROTOCOL_ERROR')
  }
  const limit = reason.startsWith('MAX_') || reason === 'OVERFLOW'
  return new CsvError(limit ? 'LIMIT_EXCEEDED' : 'FILE_INVALID', reason, line, column)
}

function positive(value: number, ceiling = 0xffffffff) {
  return Number.isInteger(value) && value > 0 && value <= ceiling
}

export function validatePolicy({ limits, batch, sourcePositions }: Policy): void {
  const { maxColumns, maxRecordBytes } = limits
  const { adaptive, maxInFlightBytes, targetBytes } = batch
  if (
    !positive(limits.maxBytes) ||
    !positive(maxColumns, 65536) ||
    !positive(limits.maxFieldBytes) ||
    !positive(limits.maxCells) ||
    !positive(maxRecordBytes) ||
    (limits.maxRows !== undefined && !positive(limits.maxRows)) ||
    !positive(batch.maxRows, 65536) ||
    !positive(maxInFlightBytes, maxFrame) ||
    (sourcePositions !== undefined && typeof sourcePositions !== 'boolean') ||
    maxRecordBytes + (sourcePositions ? 24 : 12) + 4 * maxColumns > maxInFlightBytes ||
    !positive(targetBytes, maxInFlightBytes) ||
    (adaptive !== undefined &&
      (!positive(adaptive.minBytes, targetBytes) ||
        !positive(adaptive.maxBytes, maxInFlightBytes) ||
        adaptive.maxBytes < targetBytes ||
        !positive(adaptive.cooldownMs, 0x7fffffff)))
  ) {
    throw new CsvError('INVALID_CONFIG')
  }
}

export function snapshot(options: CsvOptions): CsvOptions {
  try {
    const { signal, timeoutMs, limits, batch, sourcePositions } = options
    const { maxBytes, maxRows, maxColumns, maxCells, maxRecordBytes, maxFieldBytes } = limits
    const { targetBytes, maxRows: rows, maxInFlightBytes, adaptive } = batch
    const policy = {
      sourcePositions,
      limits: { maxBytes, maxRows, maxColumns, maxCells, maxRecordBytes, maxFieldBytes },
      batch: {
        targetBytes,
        maxRows: rows,
        maxInFlightBytes,
        adaptive:
          adaptive === undefined
            ? undefined
            : {
                minBytes: adaptive.minBytes,
                maxBytes: adaptive.maxBytes,
                cooldownMs: adaptive.cooldownMs,
              },
      },
    }
    if (!(signal instanceof AbortSignal) || !positive(timeoutMs, 0x7fffffff)) {
      throw new CsvError('INVALID_CONFIG')
    }
    validatePolicy(policy)
    return { signal, timeoutMs, ...policy }
  } catch {
    throw new CsvError('INVALID_CONFIG')
  }
}
