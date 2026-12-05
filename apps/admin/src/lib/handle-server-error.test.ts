import { getLocale, overwriteGetLocale } from '@/paraglide/runtime.js'
import { ORPCError, ResponseError } from '@orpc/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { INFRA_ERROR_CATALOG } from '@verluma/contract/errors'

import {
  applyServerError,
  getResponseErrorStatus,
  handleServerError,
  isTransientRequestError,
  RpcNetworkError,
} from './error-handler'

const toastError = vi.hoisted(() => vi.fn<(...args: unknown[]) => void>())

vi.mock('sonner', () => ({
  toast: {
    error: toastError,
    success: vi.fn<(...args: unknown[]) => void>(),
  },
}))

beforeEach(() => {
  vi.mocked(toastError).mockClear()
})

describe('请求错误分类', () => {
  it('使用实际响应状态，单独的错误码无法证明收到 HTTP 500', () => {
    const cause = new ResponseError({ response: { status: 403, headers: {}, body: null } })
    expect(getResponseErrorStatus(new ORPCError('INTERNAL_SERVER_ERROR', { cause }))).toBe(403)
    expect(getResponseErrorStatus(new ORPCError('INTERNAL_SERVER_ERROR'))).toBeUndefined()
  })

  it('只重试请求层标记的网络错误和暂时性网关错误', () => {
    expect(isTransientRequestError(new TypeError('组件渲染失败'))).toBe(false)
    expect(isTransientRequestError(new RpcNetworkError())).toBe(true)
    expect(isTransientRequestError(new ORPCError('SERVICE_UNAVAILABLE'))).toBe(true)
    expect(isTransientRequestError(new ORPCError('INTERNAL_SERVER_ERROR'))).toBe(false)
  })
})

describe('applyServerError', () => {
  it('shows a fallback Chinese message when the error is unknown', () => {
    applyServerError(new Error('network'))
    expect(toastError).toHaveBeenCalledWith('network')
  })

  it('maps 400 validation issues onto TanStack Form fields and includes traceId', () => {
    const setFieldMeta = vi.fn<(...args: unknown[]) => void>()
    const fakeForm = { setFieldMeta }
    const issueMessage = '字段格式不正确'

    const err = new ORPCError('VALIDATION_ERROR', {
      message: '请求参数校验失败',
      data: {
        traceId: 'trace-abc-123',
        issues: [{ path: ['code'], message: issueMessage }],
      },
    })

    const result = applyServerError(err, fakeForm)

    expect(result.traceId).toBe('trace-abc-123')
    expect(setFieldMeta).toHaveBeenCalledTimes(1)

    const [fieldName, updater] = setFieldMeta.mock.calls[0] ?? []
    expect(fieldName).toBe('code')
    expect((updater as (meta: Record<string, unknown>) => Record<string, unknown>)({})).toEqual({
      errorMap: { onServer: issueMessage },
      errorSourceMap: { onServer: 'form' },
    })
    expect(toastError).toHaveBeenCalledWith(
      '请求参数校验失败',
      expect.objectContaining({
        description: '追踪标识：trace-abc-123',
      }),
    )
  })

  it('explicitly maps 413 / 503 / 504 infrastructure errors', () => {
    handleServerError(new ORPCError('PAYLOAD_TOO_LARGE', { message: 'raw' }))
    expect(toastError).toHaveBeenLastCalledWith(INFRA_ERROR_CATALOG.PAYLOAD_TOO_LARGE.message)

    handleServerError(new ORPCError('SERVICE_UNAVAILABLE', { message: 'raw' }))
    expect(toastError).toHaveBeenLastCalledWith(INFRA_ERROR_CATALOG.SERVICE_UNAVAILABLE.message)

    handleServerError(new ORPCError('GATEWAY_TIMEOUT', { message: 'raw' }))
    expect(toastError).toHaveBeenLastCalledWith(INFRA_ERROR_CATALOG.GATEWAY_TIMEOUT.message)
  })

  it('英文界面翻译契约默认错误，并保留同码的业务详情', () => {
    const original = getLocale
    overwriteGetLocale(() => 'en')
    try {
      const result = applyServerError(
        new ORPCError('ACCOUNT_DISABLED', {
          message: '当前账号已被禁用',
          data: { traceId: 'account-trace' },
        }),
      )
      expect(result.message).toBe('This account has been disabled.')
      expect(result.traceId).toBe('account-trace')
      expect(
        applyServerError({ code: 'VALIDATION_ERROR', message: '请求参数校验失败' }).message,
      ).toBe('Request validation failed')
      expect(
        applyServerError({ code: 'VALIDATION_ERROR', message: '该编码已经绑定到审批流程' }).message,
      ).toBe('该编码已经绑定到审批流程')
    } finally {
      overwriteGetLocale(original)
    }
  })
})
