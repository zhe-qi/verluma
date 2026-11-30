import { describe, expect, it } from 'vitest'

import { parseRetentionDays, toLoginLog } from './logic.ts'

describe('audit-logs 纯函数核心', () => {
  it('parseRetentionDays 对合法整数按 [7, 3650] 夹取', () => {
    expect(parseRetentionDays('90')).toBe(90)
    expect(parseRetentionDays('5')).toBe(7)
    expect(parseRetentionDays('9999')).toBe(3650)
    expect(parseRetentionDays(' 30 ')).toBe(30)
  })

  it('parseRetentionDays 对缺失、0、负数、非法进制与浮点一律回退默认值', () => {
    expect(parseRetentionDays(undefined)).toBe(90)
    expect(parseRetentionDays('')).toBe(90)
    expect(parseRetentionDays('abc')).toBe(90)
    expect(parseRetentionDays('12.5')).toBe(90)
    expect(parseRetentionDays('0')).toBe(90)
    expect(parseRetentionDays('-5')).toBe(90)
    expect(parseRetentionDays('0x10')).toBe(90)
    expect(parseRetentionDays('1e3')).toBe(90)
    expect(parseRetentionDays('7', 30)).toBe(7)
    expect(parseRetentionDays(undefined, 180)).toBe(180)
  })

  it('toLoginLog 将 createdAt 转 ISO 8601 并保留可空字段', () => {
    const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)
    const dto = toLoginLog({
      id: 'log-1',
      userId: null,
      username: 'admin',
      userName: null,
      departmentId: null,
      eventType: 'login_failed',
      status: 'failed',
      failureReason: '密码错误',
      ipAddress: '127.0.0.1',
      userAgent: null,
      traceId: 'trace-1',
      createdAt: at,
    })
    expect(dto.createdAt).toBe(at.toString())
    expect(dto.userName).toBeNull()
    expect(dto.failureReason).toBe('密码错误')
  })
})
