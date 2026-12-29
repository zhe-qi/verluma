// 飞书官方 Node SDK ws-client/proto-buf/pbbp2.js 的 Frame 和 Header 消息。
// 仅支持已核对的字段与线格式，拒绝未知类型、重复头和截断数据。ACK 原样保留 uint64 标识。
const limit = 512 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

function check(valid: unknown): asserts valid {
  if (!valid) {
    throw new Error('飞书事件帧无效')
  }
}

function varint(value: number) {
  const bytes = []
  do {
    const next = value % 128
    value = Math.floor(value / 128)
    bytes.push(value > 0 ? next + 128 : next)
  } while (value > 0)
  return Buffer.from(bytes)
}

function field(tag: number, bytes: Buffer) {
  return Buffer.concat([Buffer.from([tag]), varint(bytes.length), bytes])
}

function header(key: string, value: string) {
  return field(42, Buffer.concat([field(10, Buffer.from(key)), field(18, Buffer.from(value))]))
}

export function feishuPing(service: number) {
  return Buffer.concat([
    Buffer.from([8, 0, 16, 0, 24]),
    varint(service),
    Buffer.from([32, 0]),
    header('type', 'ping'),
  ])
}

class Reader {
  readonly bytes: Buffer
  offset = 0
  constructor(bytes: Buffer) {
    this.bytes = bytes
  }
  get more() {
    return this.offset < this.bytes.length
  }
  int() {
    let value = 0n
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const byte = this.bytes[this.offset++]
      check(byte !== undefined && (shift < 63n || byte <= 1))
      value |= BigInt(byte & 127) << shift
      if (byte < 128) {
        return value
      }
    }
    throw new Error('飞书事件帧整数越界')
  }
  data(max: number) {
    const length = Number(this.int())
    const start = this.offset
    this.offset += length
    check(length <= max && this.offset <= this.bytes.length)
    return this.bytes.subarray(start, this.offset)
  }
}

function decodeHeader(input: Buffer) {
  const reader = new Reader(input)
  const values = new Map<bigint, string>()
  while (reader.more) {
    const tag = reader.int()
    check((tag === 10n || tag === 18n) && !values.has(tag))
    values.set(tag, utf8.decode(reader.data(1024)))
  }
  const key = values.get(10n)
  const value = values.get(18n)
  check(key && value !== undefined)
  return { key, value }
}

function readFrame(input: ArrayBuffer, service: number) {
  check(input.byteLength <= limit)
  const reader = new Reader(Buffer.from(input))
  const tags = new Set<number>()
  const headers = new Map<string, string>()
  const metadata: Buffer[] = []
  let method: bigint | undefined
  let payload: Buffer | undefined
  while (reader.more) {
    const start = reader.offset
    const tag = Number(reader.int())
    check(tag === 42 || !tags.has(tag))
    tags.add(tag)
    switch (tag) {
      case 8:
      case 16:
        reader.int()
        break
      case 24:
        check(reader.int() === BigInt(service))
        break
      case 32:
        method = reader.int()
        break
      case 42: {
        const { key, value } = decodeHeader(reader.data(2048))
        check(headers.size < 32 && !headers.has(key) && key !== 'biz_rt')
        headers.set(key, value)
        break
      }
      case 50:
      case 58:
      case 74:
        reader.data(1024)
        break
      case 66:
        payload = reader.data(limit)
        continue
      default:
        throw new Error('未知飞书事件字段')
    }
    metadata.push(reader.bytes.subarray(start, reader.offset))
  }
  check(tags.has(8) && tags.has(16) && tags.has(24))
  const type = headers.get('type')
  if (method === 0n && type === 'pong') {
    return null
  }
  check(method === 1n && type === 'event' && payload?.length)
  const id = headers.get('message_id')
  const total = headers.get('sum')
  const index = headers.get('seq')
  check(
    id &&
      /^\S{1,256}$/.test(id) &&
      total &&
      /^\d{1,2}$/.test(total) &&
      index &&
      /^\d{1,2}$/.test(index),
  )
  check(Number(total) <= 32 && Number(index) < Number(total))
  const started = performance.now()
  return {
    id,
    total: Number(total),
    index: Number(index),
    trace: headers.get('trace_id'),
    payload,
    ack: () =>
      Buffer.concat([
        ...metadata,
        header('biz_rt', String(Math.floor(performance.now() - started))),
        field(66, Buffer.from('{"code":200}')),
      ]),
  }
}

interface Fragments {
  readonly trace?: string
  readonly parts: (Buffer | undefined)[]
  readonly expires: number
  size: number
}

/** 缓存仅归一次连接所有，乱序分片按序合并后才做一次 UTF-8 解码。 */
export class FeishuFrames {
  readonly #pending = new Map<string, Fragments>()
  clear() {
    this.#pending.clear()
  }
  expire() {
    const now = performance.now()
    for (const [id, group] of this.#pending) {
      if (group.expires <= now) {
        this.#pending.delete(id)
      }
    }
  }
  push(input: ArrayBuffer, service: number) {
    const frame = readFrame(input, service)
    if (!frame) {
      return 'pong'
    }
    const { id, trace, total, index, payload, ack } = frame
    this.expire()
    let group = this.#pending.get(id)
    if (!group) {
      check(this.#pending.size < 8)
      group = {
        trace,
        parts: Array.from({ length: total }),
        expires: performance.now() + 10_000,
        size: 0,
      }
      this.#pending.set(id, group)
    }
    const previous = group.parts[index]
    if (
      group.parts.length !== total ||
      group.trace !== trace ||
      (previous && !previous.equals(payload)) ||
      group.size + (previous ? 0 : payload.length) > limit
    ) {
      this.#pending.delete(id)
      return null
    }
    if (!previous) {
      group.parts[index] = payload
      group.size += payload.length
    }
    if (!group.parts.every((part) => part !== undefined)) {
      return null
    }
    this.#pending.delete(id)
    const body: unknown = JSON.parse(utf8.decode(Buffer.concat(group.parts)))
    return { body, ack }
  }
}
