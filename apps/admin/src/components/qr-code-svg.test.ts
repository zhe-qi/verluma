import { describe, expect, it } from 'vitest'

import { encodeQrMatrix } from './qr-code-svg'

const SAMPLE_URI = 'otpauth://totp/Verluma:admin?secret=JBSWY3DPEHPK3PXP&issuer=Verluma'

describe('encodeQrMatrix', () => {
  it('生成合法边长的方阵', () => {
    const matrix = encodeQrMatrix(SAMPLE_URI)
    const size = matrix.length
    expect(size % 4).toBe(1)
    expect(size).toBeGreaterThanOrEqual(21)
    for (const row of matrix) {
      expect(row).toHaveLength(size)
    }
  })

  it('三个角均存在定位图形', () => {
    const matrix = encodeQrMatrix(SAMPLE_URI)
    const size = matrix.length

    const expectFinder = (top: number, left: number): void => {
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 7; x += 1) {
          const distance = Math.max(Math.abs(x - 3), Math.abs(y - 3))
          const expected = distance !== 2
          expect(matrix[top + y][left + x]).toBe(expected)
        }
      }
    }

    expectFinder(0, 0)
    expectFinder(0, size - 7)
    expectFinder(size - 7, 0)
  })

  it('定位图形之间包含交替时序图形', () => {
    const matrix = encodeQrMatrix(SAMPLE_URI)
    const size = matrix.length
    for (let x = 8; x < size - 8; x += 1) {
      expect(matrix[6][x]).toBe(x % 2 === 0)
      expect(matrix[x][6]).toBe(x % 2 === 0)
    }
  })

  it('可编码 250 字节的 UTF-8 数据而不抛错', () => {
    const ascii = 'A'.repeat(250)
    expect(() => encodeQrMatrix(ascii)).not.toThrow()

    const multibyte = 'ä'.repeat(125)
    expect(new TextEncoder().encode(multibyte)).toHaveLength(250)
    expect(() => encodeQrMatrix(multibyte)).not.toThrow()
  })
})
