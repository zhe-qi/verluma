import { crc32, inflateSync } from 'node:zlib'

import { describe, expect, it } from 'vitest'

import { createScreenTileRenderer } from './index.ts'

function decodeGrayPng(url: string): Uint8Array {
  expect(url).toMatch(/^data:image\/png;base64,/)
  const bytes = Buffer.from(url.slice('data:image/png;base64,'.length), 'base64')
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  let offset = 8
  const chunks: Buffer[] = []
  for (const name of ['IHDR', 'IDAT', 'IEND']) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 8 + length
    expect(bytes.toString('ascii', offset + 4, offset + 8)).toBe(name)
    expect(bytes.readUInt32BE(end)).toBe(crc32(bytes.subarray(offset + 4, end)))
    chunks.push(bytes.subarray(offset + 8, end))
    offset = end + 4
  }
  expect(offset).toBe(bytes.length)
  // 8 位灰度、无透明色块和透明度通道，所有像素的 alpha 都为 255。
  expect(chunks[0]!.toString('hex')).toBe('00000100000001000800000000')
  expect(chunks[2]!.length).toBe(0)
  const raw = inflateSync(chunks[1]!)
  expect(raw.length).toBe(256 * 257)
  const pixels = new Uint8Array(256 * 256)
  for (let row = 0; row < 256; row++) {
    const start = row * 257
    expect(raw[start]).toBe(0)
    pixels.set(raw.subarray(start + 1, start + 257), row * 256)
  }
  return pixels
}

describe('服务端盲水印图块', () => {
  const render = createScreenTileRenderer('测试密钥', true)

  it('两个 PNG 完整有效且所有像素互为反色', async () => {
    const tile = await render(0x12345678)
    expect(tile.tilePx).toBe(256)
    const light = decodeGrayPng(tile.lightPngDataUrl)
    const dark = decodeGrayPng(tile.darkPngDataUrl!)
    expect(new Set(light)).toEqual(new Set([253, 254, 255]))
    expect(new Set(dark)).toEqual(new Set([0, 1, 2]))
    expect(light.every((value, i) => value + dark[i]! === 255)).toBe(true)
  })

  it('密钥与载荷决定图块，深色开关独立', async () => {
    const tile = await render(0xffffffff)
    const lightOnly = await createScreenTileRenderer('测试密钥', false)(0xffffffff)
    expect(lightOnly).toEqual({ ...tile, darkPngDataUrl: null })
    expect((await render(1)).lightPngDataUrl).not.toBe(tile.lightPngDataUrl)
    expect(
      (await createScreenTileRenderer('另一密钥', false)(0xffffffff)).lightPngDataUrl,
    ).not.toBe(tile.lightPngDataUrl)
  })

  it.each([0, -1, 0.5, 0x100000000, Number.NaN])('拒绝越界或非整数 ID %s', async (id) => {
    await expect(render(id)).rejects.toThrow(RangeError)
  })
})
