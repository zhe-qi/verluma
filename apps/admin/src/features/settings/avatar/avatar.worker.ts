import createEncoder from '@jsquash/webp/codec/enc/webp_enc.js'
import webpUrl from '@jsquash/webp/codec/enc/webp_enc.wasm?url'
import { defaultOptions } from '@jsquash/webp/meta'

import wasmUrl from './avatar.wasm?url'
import { crop, type Job } from './transform'

async function processImage({ src, state, size, quality, png }: Job) {
  const { left, top, side } = crop(src, state)
  const x = Math.floor(left),
    y = Math.floor(top)
  const cv = new OffscreenCanvas(
    Math.min(src.width - x, Math.ceil(left + side) - x),
    Math.min(src.height - y, Math.ceil(top + side) - y),
  )
  const ctx = cv.getContext('2d')
  if (!ctx) {
    throw Error('无法创建裁剪画布')
  }
  ctx.drawImage(src, -x, -y)
  src.close()
  const { data } = ctx.getImageData(0, 0, cv.width, cv.height)
  const { instance } = await WebAssembly.instantiate(await (await fetch(wasmUrl)).arrayBuffer())
  const e = instance.exports as WebAssembly.Exports & {
    memory: WebAssembly.Memory
    alloc: (n: number) => number
    render: (...args: number[]) => number
  }
  const ptr = e.alloc(data.length)
  new Uint8Array(e.memory.buffer, ptr, data.length).set(data)
  const { r, f, b, c, s } = state
  const out = e.render(
    cv.width,
    cv.height,
    left - x,
    top - y,
    side,
    size,
    r,
    f,
    b / 100,
    c / 100,
    s / 100,
  )
  const rgba = new Uint8ClampedArray(e.memory.buffer, out, size * size * 4)
  if (png) {
    cv.width = cv.height = size
    ctx.putImageData(new ImageData(rgba, size, size), 0, 0)
    return cv.convertToBlob({ type: 'image/png' })
  }
  const encoder = await createEncoder({ locateFile: () => webpUrl })
  const bytes = encoder.encode(rgba, size, size, {
    ...defaultOptions,
    lossless: quality === null ? 1 : 0,
    quality: quality ?? 75,
    exact: 1,
  })
  if (!bytes) {
    throw Error('头像编码失败')
  }
  return new Blob([bytes.slice()], { type: 'image/webp' })
}
self.onmessage = ({ data }: MessageEvent<Job>) => {
  void processImage(data).then(
    (blob) => self.postMessage(blob),
    () => self.postMessage(null),
  )
}
