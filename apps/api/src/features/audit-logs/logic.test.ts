import { describe, expect, it } from 'vitest'

import { parseRetentionDays, toLoginLog } from './logic.ts'

describe('audit-logs 纯函数核心', () => {
  it('仅未配置时使用 90 天；严格解析十进制天数与声明类型', () => {
    expect(parseRetentionDays(undefined)).toBe(90)
    for (const value of ['7', '0365', '3650']) {
      expect(parseRetentionDays({ value, valueType: 'number' })).toBe(Number(value))
    }
    for (const value of ['0', '-5', '6', '3651', ' 30 ', '90\n', '365.0', '0x10', '1e3', '']) {
      expect(parseRetentionDays({ value, valueType: 'number' })).toBeNull()
    }
    expect(parseRetentionDays({ value: '365', valueType: 'string' })).toBeNull()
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
