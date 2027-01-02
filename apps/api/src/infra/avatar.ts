import { readFile } from 'node:fs/promises'

import { PROFILE_AVATAR_MAX_BYTES } from '@verluma/contract'

interface Decoder {
  memory: { buffer: ArrayBuffer }
  alloc: (size: number) => number
  verify: () => number
}

// API 的 TS 环境只引入 ES 与 Node 类型，不引入浏览器 DOM。
const runtime = (
  globalThis as typeof globalThis & {
    WebAssembly: {
      Module: new (bytes: Uint8Array) => object
      Instance: new (module: object) => { exports: Decoder }
    }
  }
).WebAssembly
let moduleCache: object | undefined

// 限定为单帧 WebP。只允许编码器生成的图像块，禁止动画、元数据和额外载荷。
function isStillWebp(bytes: Buffer) {
  if (
    bytes.length < 25 ||
    bytes.length > PROFILE_AVATAR_MAX_BYTES ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('latin1', 8, 12) !== 'WEBP'
  ) {
    return false
  }
  const chunks: string[] = []
  for (let i = 12; i < bytes.length;) {
    if (i + 8 > bytes.length || chunks.length >= 3) {
      return false
    }
    const kind = bytes.toString('latin1', i, i + 4)
    const length = bytes.readUInt32LE(i + 4)
    if (length === 0 || (kind === 'VP8X' && (length !== 10 || bytes[i + 8] !== 16))) {
      return false
    }
    chunks.push(kind)
    i += 8 + length + (length % 2)
    if (i > bytes.length) {
      return false
    }
  }
  return ['VP8 ', 'VP8L', 'VP8XALPHVP8 '].includes(chunks.join(''))
}

export async function validateAvatar(file: File) {
  if (file.size > PROFILE_AVATAR_MAX_BYTES || file.type !== 'image/webp') {
    return null
  }
  const bytes = Buffer.from(await file.arrayBuffer())
  if (!isStillWebp(bytes)) {
    return null
  }
  moduleCache ??= new runtime.Module(
    await readFile(new URL('./avatar-verify.wasm', import.meta.url)),
  )
  const decoder = new runtime.Instance(moduleCache).exports
  const ptr = decoder.alloc(bytes.length)
  new Uint8Array(decoder.memory.buffer, ptr, bytes.length).set(bytes)
  try {
    return decoder.verify() === 1 ? bytes : null
  } catch {
    // 解码器在独立实例内触发内存上限或陷阱时拒绝输入。
    return null
  }
}
