import { interruptible, open, type Session } from './process.ts'
import {
  check,
  control,
  handshake,
  type Operation,
  type Options,
  type RowBatch,
  type SheetSelector,
  tag,
  validName,
  within,
} from './protocol.ts'
import { batchTarget, rowDecoder, upload, type WriteSheet, writeSheets } from './streams.ts'
import { structuredBatches } from './structured.ts'

export {
  ExcelizeError,
  type ExcelizeLimits,
  type ErrorCode,
  type RowBatch,
  type SheetSelector,
} from './protocol.ts'
export type { WriteSheet } from './streams.ts'

async function start(
  op: Operation,
  options: Options,
  sheets?: readonly SheetSelector[],
  values?: 'raw' | 'display',
) {
  const hello = handshake(op, options, sheets, values)
  const session = await open(op, options)
  try {
    await session.send(tag.hello, hello.body)
    hello.verify(await session.receive())
    return { session, batch: hello.batch }
  } catch (error) {
    const failure = session.failure(error)
    await session.close()
    throw failure
  }
}

function inspect(body: Buffer, maxSheets: number) {
  const { sheets } = control(body)
  check(Array.isArray(sheets) && sheets.length > 0 && sheets.length <= maxSheets)
  const names = new Set<string>()
  return {
    sheets: sheets.map((entry: unknown, i) => {
      check(entry !== null && typeof entry === 'object')
      const { name, index, visible, dimension } = entry as Record<string, unknown>
      check(index === i && validName(name) && !names.has(name.toLowerCase()))
      check(
        typeof visible === 'boolean' &&
          typeof dimension === 'string' &&
          Buffer.byteLength(dimension) <= 64,
      )
      names.add(name.toLowerCase())
      return { name, index: i, visible, dimension }
    }),
  }
}

/** 调用方负责源快照校验。子进程在返回元数据或行之前预检整个工作簿。 */
export async function inspectWorkbook(source: AsyncIterable<Uint8Array>, options: Options) {
  const { session } = await start('inspect', options)
  try {
    const { first, bytes } = await upload(session, source, options.limits)
    check(first.type === tag.info)
    const result = inspect(first.body, options.limits.maxSheets)
    const end = await session.receive()
    check(end.type === tag.done)
    await session.finish(end.body, bytes)
    return result
  } catch (error) {
    throw session.failure(error)
  } finally {
    await session.close()
  }
}

type ReadOptions = Options & {
  sheet?: SheetSelector | readonly SheetSelector[]
  values?: 'raw' | 'display'
}

/** 按指定工作表顺序拉取。空行也有物理行号，调用方自行决定是否跳过。 */
export async function* readRows(
  source: AsyncIterable<Uint8Array>,
  options: ReadOptions,
): AsyncGenerator<RowBatch> {
  const sheet = options.sheet ?? { index: 0 }
  const selections = Array.isArray(sheet) ? sheet : [sheet]
  const { session, batch } = await start('read', options, selections, options.values ?? 'display')
  try {
    const target = batchTarget(batch)
    const decode = rowDecoder(options.limits, selections)
    const { first, bytes } = await upload(session, source, options.limits)
    let frame = first
    while (frame.type === tag.rows) {
      const decoded = decode(frame.body, { rows: batch.rows, bytes: target.bytes })
      const started = performance.now()
      yield decoded
      target.observe(started, frame.body.length, decoded.rows.length)
      const next = batch.adaptive ? Buffer.alloc(4) : undefined
      next?.writeUInt32LE(target.bytes)
      // oxlint-disable-next-line no-await-in-loop -- 仅在消费方再次拉取时续发一批额度
      await session.send(tag.ack, next)
      // oxlint-disable-next-line no-await-in-loop -- 一次只接收一批
      frame = await session.receive()
    }
    check(frame.type === tag.done)
    await session.finish(frame.body, bytes)
  } catch (error) {
    throw session.failure(error)
  } finally {
    await session.close()
  }
}

type WriteOptions = Options & {
  sheets: readonly WriteSheet[]
  output: { write(chunk: Uint8Array, signal: AbortSignal): Promise<void> }
}

async function output(session: Session, options: WriteOptions) {
  let bytes = 0
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- 接收端写完才能取下一块
    const frame = await session.receive()
    if (frame.type === tag.done) {
      check(bytes > 0)
      // oxlint-disable-next-line no-await-in-loop -- 终帧、EOF 和退出码必须全部通过
      await session.finish(frame.body, bytes)
      return { bytes }
    }
    check(frame.type === tag.file && frame.body.length > 0)
    within(frame.body.length <= options.limits.maxOutputBytes - bytes)
    bytes += frame.body.length
    // oxlint-disable-next-line no-await-in-loop -- 下游容量决定读取节奏
    await interruptible(options.output.write(frame.body, session.signal), session.signal)
  }
}

/** 输出仅供暂存。调用成功返回后才可完成上传或发布文件。 */
export async function writeRows(options: WriteOptions) {
  const { session, batch } = await start('write', options)
  try {
    await writeSheets(session, options.sheets, options.limits, batch)
    return await output(session, options)
  } catch (error) {
    throw session.failure(error)
  } finally {
    await session.close()
  }
}

export type { StructuredCell } from './structured.ts'

/** 不上传业务数据，仍检查握手、成功终帧和进程退出。 */
export async function checkExcelize(signal: AbortSignal): Promise<void> {
  const { session } = await start('check', {
    signal,
    limits: {
      maxInputBytes: 1,
      maxOutputBytes: 1,
      maxUnzipBytes: 1,
      maxTempBytes: 1,
      maxRows: 1,
      maxColumns: 1,
      maxSheets: 1,
      maxCells: 1,
      maxFrameBytes: 65536,
      timeoutMs: 5000,
      queueTimeoutMs: 1000,
      maxProcesses: 1,
      maxQueue: 2,
      cpu: 1,
      memoryBytes: 64 << 20,
    },
  })
  try {
    const end = await session.receive()
    check(end.type === tag.done)
    await session.finish(end.body, 0)
  } catch (error) {
    throw session.failure(error)
  } finally {
    await session.close()
  }
}

/** 按工作簿顺序返回稀疏行和工作表元数据。完整消费且校验终帧后才能发布结果。 */
export async function* readStructuredRows(source: AsyncIterable<Uint8Array>, options: Options) {
  const { session, batch } = await start('structured', options)
  try {
    const { first, bytes } = await upload(session, source, options.limits)
    const end = yield* structuredBatches(session, first, options.limits, batch)
    await session.finish(end, bytes)
  } catch (error) {
    throw session.failure(error)
  } finally {
    await session.close()
  }
}
