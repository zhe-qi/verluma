import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  WATERMARK_CODE_PREFIX,
  WATERMARK_PAYLOAD_ID_MAX,
  WATERMARK_PAYLOAD_ID_MIN,
  WATERMARK_TAMPER_USER_LIMIT_PER_MIN,
  decodePayloadIdBytes,
  encodePayloadIdBytes,
  evaluateIssueRateLimit,
  evaluateTamperOwnership,
  evaluateTamperThrottle,
  formatTraceCodeFromBytes,
  isValidTraceCode,
  normalizeWatermarkPagePath,
  resolveLookupQuery,
  sanitizeTamperDetail,
} from './logic.ts'

describe('watermarks/logic 属性与边界不变量', () => {
  it('任意 >=16 字节随机熵生成的追踪码恒满足格式且不含易混淆字符', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 32 }), (bytes) => {
        const code = formatTraceCodeFromBytes(bytes)
        expect(code.startsWith(WATERMARK_CODE_PREFIX)).toBe(true)
        expect(isValidTraceCode(code)).toBe(true)
        const suffix = code.slice(WATERMARK_CODE_PREFIX.length)
        expect(suffix).not.toMatch(/[01ILOU]/)
      }),
    )
  })

  it('4 字节大端 payloadId 编解码严格可逆且拒绝越界值', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: WATERMARK_PAYLOAD_ID_MIN, max: WATERMARK_PAYLOAD_ID_MAX }),
        (payloadId) => {
          const encoded = encodePayloadIdBytes(payloadId)
          expect(encoded.byteLength).toBe(4)
          expect(decodePayloadIdBytes(encoded)).toBe(payloadId)
        },
      ),
    )

    expect(() => encodePayloadIdBytes(0)).toThrow(RangeError)
    expect(() => encodePayloadIdBytes(-1)).toThrow(RangeError)
    expect(() => encodePayloadIdBytes(WATERMARK_PAYLOAD_ID_MAX + 1)).toThrow(RangeError)
    expect(decodePayloadIdBytes(new Uint8Array([0, 0, 0, 0]))).toBeNull()
    expect(decodePayloadIdBytes(new Uint8Array([0x80, 0, 0, 0]))).toBeNull()
    expect(decodePayloadIdBytes(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  it('normalizeWatermarkPagePath 剥离查询串与锚点并保持前缀规范', () => {
    expect(normalizeWatermarkPagePath('  /example?token=secret#row-1  ')).toBe('/example')
    expect(normalizeWatermarkPagePath('///system//users//?page=2')).toBe('/system/users/')
    expect(normalizeWatermarkPagePath('export:dicts')).toBe('export:dicts')
  })

  it('evaluateTamperOwnership 对缺失、越权与归属本人三态严格收敛', () => {
    expect(evaluateTamperOwnership(null, 'u1')).toEqual({ kind: 'missing' })
    expect(evaluateTamperOwnership({ userId: null }, 'u1')).toEqual({ kind: 'forbidden' })
    expect(evaluateTamperOwnership({ userId: 'u2' }, 'u1')).toEqual({ kind: 'forbidden' })
    expect(evaluateTamperOwnership({ userId: 'u1' }, 'u1')).toEqual({ kind: 'allowed' })
  })

  it('evaluateTamperThrottle 与 evaluateIssueRateLimit 边界判定准确', () => {
    expect(evaluateTamperThrottle(1, 1)).toEqual({ kind: 'record' })
    expect(evaluateTamperThrottle(1, WATERMARK_TAMPER_USER_LIMIT_PER_MIN)).toEqual({
      kind: 'record',
    })
    expect(evaluateTamperThrottle(2, 1)).toEqual({ kind: 'throttled' })
    expect(evaluateTamperThrottle(1, WATERMARK_TAMPER_USER_LIMIT_PER_MIN + 1)).toEqual({
      kind: 'throttled',
    })
    expect(evaluateIssueRateLimit(30)).toEqual({ kind: 'allowed' })
    expect(evaluateIssueRateLimit(31)).toEqual({ kind: 'limited' })
  })

  it('sanitizeTamperDetail 限制键数量与字段长度，resolveLookupQuery 按优先级归一化', () => {
    const oversized: Record<string, string> = {}
    for (let i = 0; i < 20; i += 1) {
      oversized[`k${i}`] = 'x'.repeat(400)
    }
    const clean = sanitizeTamperDetail(oversized)
    expect(clean).not.toBeNull()
    expect(Object.keys(clean ?? {})).toHaveLength(12)
    expect(String(clean?.k0).length).toBe(256)

    expect(
      resolveLookupQuery({
        traceCode: 'WM-23456789',
        payloadId: 12,
        fileSha256: 'a'.repeat(64),
      }),
    ).toEqual({ kind: 'traceCode', value: 'WM-23456789' })
    expect(resolveLookupQuery({ payloadId: 12 })).toEqual({ kind: 'payloadId', value: 12 })
    expect(resolveLookupQuery({ fileSha256: 'b'.repeat(64) })).toEqual({
      kind: 'fileSha256',
      value: 'b'.repeat(64),
    })
    expect(resolveLookupQuery({})).toBeNull()
  })
})
