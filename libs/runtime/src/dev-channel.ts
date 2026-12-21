import type { Writable } from 'node:stream'

export const consoleProtocol = 1
export const frameLimit = 128 * 1024

const clock = new Intl.DateTimeFormat('zh-CN', {
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

export function encodeEvent(
  session: string,
  app: string,
  type: string,
  data: Record<string, unknown>,
) {
  return (
    JSON.stringify({ ...data, v: consoleProtocol, session, app, type, time: clock.format() }) + '\n'
  )
}

// 不在请求路径等待 drain，也不在流外积压事件。为摘要、服务状态和丢弃计数预留空间。
export function eventWriter(output: Writable, session: string, app = 'api') {
  let dropped = 0
  function flushCount() {
    if (!output.writable || !dropped || output.writableNeedDrain) {
      return
    }
    output.write(encodeEvent(session, app, 'dropped', { count: dropped }))
    dropped = 0
  }
  output.on('drain', flushCount)
  return (type: string, frame: string) => {
    if (!output.writable) {
      return
    }
    const limit =
      type === 'detail'
        ? 64 * 1024
        : type === 'summary' || type === 'service'
          ? 512 * 1024
          : 256 * 1024
    if (output.writableLength >= limit || Buffer.byteLength(frame) > frameLimit) {
      dropped++
      return
    }
    flushCount()
    output.write(frame)
  }
}

/** socket 块边界与换行无关。超长行只保留开头，不把尾部当成下一条消息。 */
export function lineReader(limit: number, consume: (line: string) => void) {
  let pending = ''
  let overflow = false
  function read(chunk: string) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start)
      if (!overflow) {
        const segment = chunk.slice(start, end < 0 ? undefined : end)
        pending += segment.slice(0, limit + 1 - pending.length)
        overflow = pending.length > limit
      }
      if (end < 0) {
        return
      }
      const line = pending.slice(0, limit)
      pending = ''
      overflow = false
      consume(line)
      start = end + 1
    }
  }
  // 仅文本流在结束时提交尾行。协议流仍必须有完整换行。
  read.flush = () => {
    if (pending) {
      read('\n')
    }
  }
  return read
}
