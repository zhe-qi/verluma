import { ORPCError } from '@orpc/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { INFRA_ERROR_CATALOG } from '@verluma/contract/errors'

import { applyServerError, handleServerError } from './error-handler'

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
})
