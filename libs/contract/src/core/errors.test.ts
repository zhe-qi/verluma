import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
  ALL_ERROR_STATUS_MAP,
  BUSINESS_HTTP_STATUS_CODES,
  ERROR_CATALOG,
  ERROR_STATUS_MAP,
  ErrorResponseSchema,
  INFRA_ERROR_CATALOG,
  INFRA_ERROR_STATUS_MAP,
  INFRA_HTTP_STATUS_CODES,
  extractPlaceholders,
  formatErrorMessage,
  pickOrpcErrors,
  type ErrorCode,
} from './errors.ts'

describe('ERROR_CATALOG', () => {
  it('每条业务错误都映射到 8 个业务 HTTP 状态码且覆盖全部 8 个状态码', () => {
    const allowed = new Set<number>(BUSINESS_HTTP_STATUS_CODES)
    const seenStatuses = new Set<number>()

    for (const [code, def] of Object.entries(ERROR_CATALOG)) {
      expect(allowed.has(def.status), `${code} 状态码 ${def.status} 必须属于 8 个业务状态码`).toBe(
        true,
      )
      expect(ERROR_STATUS_MAP[code as ErrorCode]).toBe(def.status)
      seenStatuses.add(def.status)
    }

    expect([...seenStatuses].toSorted((a, b) => a - b)).toEqual([...BUSINESS_HTTP_STATUS_CODES])
  })

  it('基础设施状态码（304/413/502/503/504）与业务错误码严格隔离', () => {
    const businessStatusSet = new Set<number>(BUSINESS_HTTP_STATUS_CODES)
    const infraStatusSet = new Set<number>(INFRA_HTTP_STATUS_CODES)
    const businessCodeSet = new Set<string>(Object.keys(ERROR_CATALOG))

    for (const status of infraStatusSet) {
      expect(businessStatusSet.has(status)).toBe(false)
    }

    const seenInfraStatuses = new Set<number>()
    for (const [code, def] of Object.entries(INFRA_ERROR_CATALOG)) {
      expect(businessCodeSet.has(code)).toBe(false)
      expect(infraStatusSet.has(def.status)).toBe(true)
      seenInfraStatuses.add(def.status)
    }

    expect([...seenInfraStatuses].toSorted((a, b) => a - b)).toEqual([...INFRA_HTTP_STATUS_CODES])
    expect(Object.keys(ALL_ERROR_STATUS_MAP)).toHaveLength(
      Object.keys(ERROR_STATUS_MAP).length + Object.keys(INFRA_ERROR_STATUS_MAP).length,
    )
  })

  it('所有消息模板中的 {{placeholder}} 与声明的 params 键严格一一对应', () => {
    for (const [code, def] of Object.entries(ERROR_CATALOG)) {
      const stripped = def.message.replaceAll(/\{\{[a-zA-Z0-9_]+\}\}/g, '')
      expect(stripped, `${code} 消息模板存在未闭合或非法花括号`).not.toMatch(/[{}]/)

      const placeholders = extractPlaceholders(def.message)
      const declaredParams = [...def.params]

      expect(new Set(declaredParams).size, `${code} 存在重复的 params 声明`).toBe(
        declaredParams.length,
      )

      expect(
        placeholders.toSorted(),
        `${code} 占位符 [${placeholders.join(', ')}] 必须与 params [${declaredParams.join(', ')}] 一致`,
      ).toEqual(declaredParams.toSorted())
    }
  })

  it('按强类型参数准确渲染简体中文错误提示语', () => {
    expect(formatErrorMessage('UNAUTHORIZED')).toBe('请先登录后再继续操作')
    expect(formatErrorMessage('NOT_FOUND', { resource: '字典' })).toBe('未找到对应的字典')
    expect(
      formatErrorMessage('STATE_TRANSITION_CONFLICT', {
        resource: '订单',
        from: 'paid',
        to: 'draft',
      }),
    ).toBe('订单无法从状态 paid 变更为 draft')
    expect(formatErrorMessage('RATE_LIMITED', { retryAfterSeconds: 30 })).toBe(
      '请求过于频繁，请在 30 秒后重试',
    )
    expect(
      formatErrorMessage('UNIQUE_VIOLATION', { resource: '账号', field: '启用', value: false }),
    ).toBe('账号的 启用（false）已被占用')
  })

  it('生成 oRPC 错误映射并验证 ErrorResponseSchema 纯 JSON 兼容', () => {
    const map = pickOrpcErrors(['NOT_FOUND', 'CONFLICT'])
    expect(Object.keys(map)).toEqual(['NOT_FOUND', 'CONFLICT'])
    expect(map.NOT_FOUND.message).toBe(ERROR_CATALOG.NOT_FOUND.message)

    const parsed = ErrorResponseSchema.parse({
      code: 'VALIDATION_ERROR',
      message: '请求参数校验失败',
      issues: [{ path: ['email'], message: '邮箱格式不正确', code: 'invalid_format' }],
      traceId: 'trace-123',
    })
    expect(parsed.traceId).toBe('trace-123')

    const jsonSchema = z.toJSONSchema(ErrorResponseSchema)
    expect(jsonSchema.type).toBe('object')
  })

  it('ERROR_CATALOG 唯一声明重试策略：仅瞬时/并发/限流/500 错误可重试，确定性业务错误一律不可重试', () => {
    const retryableCodes = Object.entries(ERROR_CATALOG)
      .filter(([, def]) => def.retryable)
      .map(([code]) => code)
      .toSorted()

    expect(retryableCodes).toEqual([
      'IDEMPOTENCY_IN_FLIGHT',
      'INTERNAL_SERVER_ERROR',
      'OPTIMISTIC_LOCK_CONFLICT',
      'RATE_LIMITED',
    ])
    expect(ERROR_CATALOG.IMMUTABLE_RESOURCE.retryable).toBe(false)
  })
})
