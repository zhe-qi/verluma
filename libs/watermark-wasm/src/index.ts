import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { crc32, deflateSync } from 'node:zlib'

// Node 的 ESNext 类型基线未包含 WebAssembly；在包内仅声明发行物使用的 ABI。
declare const WebAssembly: {
  instantiate(bytes: Uint8Array): Promise<{
    instance: {
      exports: {
        memory?: { buffer: ArrayBuffer }
        tile_buffer: () => number
        screen_tile_rgba: (
          payloadId: number,
          blockSeed: number,
          payloadSeed: number,
          out: number,
        ) => number
      }
    }
  }>
}

const side = 256
const rgbaBytes = side * side * 4

async function loadWasm() {
  // 通过包导出定位，API 打包后仍能从部署的 workspace 依赖中读取资源。
  const bytes = await readFile(new URL(import.meta.resolve('@verluma/watermark-wasm/screen.wasm')))
  const { instance } = await WebAssembly.instantiate(bytes)
  const { memory, tile_buffer, screen_tile_rgba } = instance.exports
  if (
    !(memory?.buffer instanceof ArrayBuffer) ||
    typeof tile_buffer !== 'function' ||
    typeof screen_tile_rgba !== 'function'
  ) {
    throw new Error('水印 WASM 缺少像素缓冲区或渲染入口')
  }
  return { memory, tileBuffer: tile_buffer, render: screen_tile_rgba }
}

let wasm: ReturnType<typeof loadWasm> | undefined

function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4, 4, 'ascii')
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

function pngUrl(rows: Buffer) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(side)
  header.writeUInt32BE(side, 4)
  header[8] = 8
  // 图块各通道灰度相等且完全不透明，PNG 灰度类型可无损还原 RGBA。
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

export function createScreenTileRenderer(secret: string, enableDarkMode: boolean) {
  if (!secret) {
    throw new Error('盲水印密钥不能为空')
  }
  const digest = createHash('sha256').update(secret, 'utf8').digest()
  const blockSeed = digest.readUInt32BE(0)
  const payloadSeed = digest.readUInt32BE(4)
  return async (payloadId: number) => {
    if (!Number.isInteger(payloadId) || payloadId <= 0 || payloadId > 0xffffffff) {
      throw new RangeError('盲水印载荷必须是正的 32 位无符号整数')
    }
    wasm ??= loadWasm().catch((error: unknown) => {
      wasm = undefined
      throw error
    })
    const engine = await wasm
    const offset = engine.tileBuffer()
    if (engine.render(payloadId, blockSeed, payloadSeed, offset) !== rgbaBytes) {
      throw new Error('盲水印像素长度异常')
    }
    // 同一实例共享缓冲区，在下一次异步让出前读取完成。
    const pixels = new Uint8Array(engine.memory.buffer, offset, rgbaBytes)
    const light = Buffer.alloc(side * (side + 1))
    const dark = enableDarkMode ? Buffer.alloc(light.length) : null
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const value = pixels[(y * side + x) * 4]!
        const at = y * (side + 1) + 1 + x
        light[at] = value
        if (dark) {
          dark[at] = 255 - value
        }
      }
    }
    return { tilePx: side, lightPngDataUrl: pngUrl(light), darkPngDataUrl: dark && pngUrl(dark) }
  }
}
