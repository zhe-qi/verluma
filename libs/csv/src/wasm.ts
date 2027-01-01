import { check, decodeFrame, encodeFrame } from './frame.ts'
import {
  maxPages,
  validatePolicy,
  version,
  wasmRuntime,
  type Command,
  type Mode,
  type Policy,
  type Result,
  type WasmModule,
} from './protocol.ts'
import { reasons } from './types.ts'

const arity = {
  version: 0,
  start: 9,
  reserve: 1,
  push: 4,
  finish: 2,
  abort: 0,
  consumed: 0,
  output: 0,
  length: 0,
  ordinal: 0,
  line: 0,
  column: 0,
}
type Core = { memory: { buffer: ArrayBuffer } } & {
  [K in keyof typeof arity]: (...args: number[]) => K extends 'abort' ? void : number
}

function validateCore(
  exports: Record<string, unknown>,
): asserts exports is Record<string, unknown> & Core {
  check(exports.memory instanceof wasmRuntime.Memory)
  check(exports.memory.buffer.byteLength <= maxPages * 65536)
  for (const [name, count] of Object.entries(arity)) {
    const fn = exports[name]
    check(typeof fn === 'function' && fn.length === count)
  }
}

export function instantiate(module: WasmModule): Core {
  const { exports } = new wasmRuntime.Instance(module)
  validateCore(exports)
  check(exports.version() === version)
  return exports
}

// 所有指针和长度按 u32 解释。reserve、push、finish 均可增长内存，不能缓存旧视图。
function view(core: Core, pointer: number, length: number): Buffer {
  const start = pointer >>> 0
  const buffer = core.memory.buffer
  check(buffer.byteLength <= maxPages * 65536 && start > 0 && start + length <= buffer.byteLength)
  return Buffer.from(buffer, start, length)
}

export class WasmTask {
  readonly #core: Core
  readonly #mode: Mode
  readonly #policy: Policy
  #phase: 'input' | 'output' | 'finishing' = 'input'
  #offset = 0
  #length = 0
  #ordinal = 0
  #writeRows = 0

  constructor(core: Core, mode: Mode, policy: Policy) {
    validatePolicy(policy)
    this.#core = core
    this.#mode = mode
    this.#policy = policy
    const { limits, batch } = policy
    check(
      core.start(
        mode === 'write' ? 1 : policy.sourcePositions ? 2 : 0,
        limits.maxBytes,
        limits.maxRows ?? 0xffffffff,
        limits.maxColumns,
        limits.maxCells,
        limits.maxRecordBytes,
        limits.maxFieldBytes,
        batch.maxInFlightBytes,
        batch.maxRows,
      ) === 0,
    )
  }

  run(command: Exclude<Command, { op: 'start' }>): Result {
    switch (command.op) {
      case 'finish':
        check(this.#phase === 'input')
        this.#phase = 'finishing'
        return { kind: 'ack' }
      case 'push':
        check(this.#phase === 'input')
        this.#push(command)
        this.#phase = 'output'
        return { kind: 'ack' }
      case 'pull':
        check(this.#phase !== 'input')
        return this.#pull(command.target, command.rows)
      default:
        throw new Error('PROTOCOL_ERROR')
    }
  }

  #push(command: Extract<Command, { op: 'push' }>) {
    const core = this.#core
    const reserve = (length: number) => view(core, core.reserve(length), length)
    this.#offset = 0
    if (this.#mode === 'read') {
      check('bytes' in command && !('fields' in command))
      const { bytes } = command
      check(bytes instanceof Uint8Array && bytes.buffer instanceof ArrayBuffer)
      check(
        bytes.length > 0 &&
          bytes.length === bytes.buffer.byteLength &&
          bytes.length <= this.#policy.batch.maxInFlightBytes,
      )
      this.#length = bytes.length
      reserve(bytes.length).set(bytes)
      bytes.fill(0)
    } else {
      check('fields' in command && !('bytes' in command) && command.ordinal === this.#ordinal)
      check(this.#ordinal !== 0 || command.fields.length === 1)
      this.#length = encodeFrame(command.fields, command.frameLength, this.#policy, reserve)
      this.#writeRows = command.fields.length
    }
  }

  #need(): Result {
    this.#phase = 'input'
    return { kind: 'need' }
  }

  #pull(target: number, rows: number): Result {
    const { batch } = this.#policy
    check(
      Number.isInteger(target) &&
        target >= (batch.adaptive?.minBytes ?? batch.targetBytes) &&
        target <= (batch.adaptive?.maxBytes ?? batch.targetBytes),
    )
    check(Number.isInteger(rows) && rows > 0 && rows <= batch.maxRows)
    const finishing = this.#phase === 'finishing'
    const remaining = this.#length - this.#offset
    if (!finishing && remaining === 0) {
      return this.#need()
    }
    const core = this.#core
    const status = finishing
      ? core.finish(target, rows)
      : core.push(this.#offset, remaining, target, rows)
    if (status >= 100) {
      const reason = reasons[status - 100]
      check(reason)
      return {
        kind: 'error',
        reason,
        line: core.line() >>> 0 || undefined,
        column: core.column() >>> 0 || undefined,
      }
    }
    const consumed = core.consumed() >>> 0
    const length = core.length() >>> 0
    check(consumed <= remaining && length <= batch.maxInFlightBytes)
    this.#offset += consumed
    if (status === 0) {
      check(!finishing && this.#mode === 'read' && consumed === remaining && length === 0)
      return this.#need()
    }
    if (status === 3) {
      check(finishing && length === 0 && this.#ordinal > 0)
      return { kind: 'done' }
    }

    const ordinal = core.ordinal() >>> 0
    check(ordinal === this.#ordinal && length > 0)
    const output = view(core, core.output(), length)
    if (this.#mode === 'write') {
      check(status === 4 && !finishing && consumed === remaining && this.#writeRows <= rows)
      check(length <= target || this.#writeRows === 1)
      this.#ordinal += this.#writeRows
      // 必须复制。转移线性内存或池化 Buffer 会破坏后续调用。
      return { kind: 'bytes', bytes: new Uint8Array(output), ordinal }
    }
    check(status === (ordinal === 0 ? 1 : 2))
    const event = decodeFrame(output, ordinal, this.#policy, rows, target)
    this.#ordinal += event.kind === 'header' ? 1 : event.rows.length
    return { kind: 'event', event, length, ordinal }
  }

  close() {
    try {
      this.#core.abort()
    } finally {
      new Uint8Array(this.#core.memory.buffer).fill(0)
    }
  }
}
