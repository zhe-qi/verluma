import { StepUpCancelled } from '@/lib/step-up'
import { m } from '@/paraglide/messages.js'
import { ORPCError, ResponseError } from '@orpc/client'
import { toast } from 'sonner'

import {
  ALL_ERROR_STATUS_MAP,
  ERROR_CATALOG,
  type ErrorCode,
  type ErrorData,
  type ErrorIssue,
} from '@verluma/contract/errors'

type ServerErrorPayload = Partial<ErrorData> & {
  readonly status?: number
  readonly code?: string
  readonly message: string
}

export class RpcNetworkError extends Error {
  override name = 'RpcNetworkError'
}

const INFRA_STATUS_MAP: Readonly<Partial<Record<number, () => string>>> = {
  413: m.error_payload,
  502: m.error_gateway,
  503: m.error_unavailable,
  504: m.error_timeout,
}

const businessMessages = new Map<ErrorCode, () => string>([
  ['BAD_REQUEST', m.api_bad_request],
  ['VALIDATION_ERROR', m.api_validation],
  ['INVALID_CURSOR', m.api_cursor],
  ['EMPTY_PATCH', m.api_empty_patch],
  ['UNAUTHORIZED', m.api_unauthorized],
  ['SESSION_EXPIRED', m.auth_session_expired],
  ['INVALID_CREDENTIALS', m.login_invalid_credentials],
  ['ACCOUNT_DISABLED', m.api_account_disabled],
  ['STEP_UP_INVALID', m.step_up_invalid],
  ['TWO_FACTOR_REQUIRED', m.step_up_enroll],
  ['STEP_UP_REQUIRED', m.step_up_title],
  ['PASSWORD_CHANGE_REQUIRED', m.api_change_password],
  ['INTERNAL_SERVER_ERROR', m.api_internal],
])

function businessMessage(code: unknown, message: string): string {
  if (typeof code === 'string' && Object.hasOwn(ERROR_CATALOG, code)) {
    const key = code as ErrorCode
    // 同一错误码可以携带更具体的诊断，只对契约默认提示应用译文。
    if (message === ERROR_CATALOG[key].message) {
      return businessMessages.get(key)?.() ?? message
    }
  }
  return message
}

function getKnownErrorStatus(code: string): number | undefined {
  return Object.hasOwn(ALL_ERROR_STATUS_MAP, code)
    ? ALL_ERROR_STATUS_MAP[code as keyof typeof ALL_ERROR_STATUS_MAP]
    : undefined
}

export function getResponseErrorStatus(error: unknown): number | undefined {
  const responseError = error instanceof ORPCError ? error.cause : error
  if (responseError instanceof ResponseError && responseError.response.status >= 400) {
    return responseError.response.status
  }
  return undefined
}

export function getRequestErrorStatus(error: unknown): number | undefined {
  return (
    getResponseErrorStatus(error) ??
    (error instanceof ORPCError ? getKnownErrorStatus(error.code) : undefined)
  )
}

export function isTransientRequestError(error: unknown): boolean {
  if (error instanceof RpcNetworkError) {
    return true
  }
  const status = getRequestErrorStatus(error)
  return status === 502 || status === 503 || status === 504
}

export function extractServerError(error: unknown): ServerErrorPayload {
  if (error instanceof RpcNetworkError) {
    return { message: m.error_page_network() }
  }

  if (error instanceof ORPCError) {
    const data =
      typeof error.data === 'object' && error.data !== null
        ? (error.data as {
            readonly traceId?: unknown
            readonly issues?: unknown
          })
        : {}

    const traceId =
      typeof data.traceId === 'string' && data.traceId.length > 0 ? data.traceId : undefined
    const issues = Array.isArray(data.issues) ? (data.issues as ErrorIssue[]) : undefined
    const status = getRequestErrorStatus(error)
    const infraMessage = status ? INFRA_STATUS_MAP[status] : undefined

    return {
      status,
      code: error.code,
      message: infraMessage?.() ?? businessMessage(error.code, error.message || m.error_request()),
      traceId,
      issues,
    }
  }

  if (error instanceof ResponseError) {
    const status = getResponseErrorStatus(error)
    const message = status === undefined ? undefined : INFRA_STATUS_MAP[status]?.()
    return { status, message: message ?? m.error_request() }
  }

  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const status = typeof record.status === 'number' ? record.status : undefined
    if (status === 204) {
      return { status, message: m.error_no_updates() }
    }
    if (status && INFRA_STATUS_MAP[status]) {
      return {
        status,
        message: INFRA_STATUS_MAP[status](),
        traceId: typeof record.traceId === 'string' ? record.traceId : undefined,
      }
    }
    if (typeof record.message === 'string' && record.message.length > 0) {
      return {
        status,
        code: typeof record.code === 'string' ? record.code : undefined,
        message: businessMessage(record.code, record.message),
        traceId: typeof record.traceId === 'string' ? record.traceId : undefined,
        issues: Array.isArray(record.issues) ? (record.issues as ErrorIssue[]) : undefined,
      }
    }
  }

  if (error instanceof Error && error.message.length > 0) {
    return { message: error.message }
  }

  return { message: m.error_action() }
}

function showErrorToast(message: string, traceId?: string): void {
  if (!traceId) {
    toast.error(message)
    return
  }

  toast.error(message, {
    description: m.error_trace({ traceId }),
    action: {
      label: m.trace_copy(),
      onClick: () => {
        // 浏览器可能未提供剪贴板，访问或写入失败都由同一个错误提示处理。
        void Promise.resolve()
          .then(() => navigator.clipboard.writeText(traceId))
          .then(
            () => toast.success(m.trace_copied()),
            () => toast.error(m.trace_copy_failed()),
          )
      },
    },
  })
}

/**
 * 统一服务端错误映射器：
 * - 自动将后端 `400/422` 字段级 `issues` 回填到 TanStack Form 对应字段；
 * - 显式覆盖 `413`（请求体过大）/ `503`（服务不可用）/ `504`（网关超时）基础设施错误；
 * - 在错误提示中附带 `traceId` 并支持一键复制排查。
 */
interface ServerErrorFormMeta {
  readonly errorMap?: Readonly<Record<string, unknown>>
  readonly errorSourceMap?: Readonly<Record<string, unknown>>
}

interface ServerErrorForm {
  setFieldMeta: (
    name: string,
    updater: (meta: ServerErrorFormMeta | undefined) => Record<string, unknown>,
  ) => void
}

function applyIssuesToForm(form: unknown, issues: readonly ErrorIssue[]): void {
  const target = form as ServerErrorForm

  for (const issue of issues) {
    const fieldPath = issue.path.map((seg) => String(seg)).join('.')
    if (fieldPath.length === 0) {
      continue
    }
    target.setFieldMeta(fieldPath, (meta) => ({
      ...meta,
      errorMap: { ...meta?.errorMap, onServer: issue.message },
      errorSourceMap: { ...meta?.errorSourceMap, onServer: 'form' },
    }))
  }
}

export function applyServerError(
  error: unknown,
  form?: unknown,
  formatMessage?: (message: string) => string,
): ServerErrorPayload {
  if (error instanceof StepUpCancelled) {
    return { message: '' }
  }
  const parsed = extractServerError(error)

  if (form && parsed.issues && parsed.issues.length > 0) {
    applyIssuesToForm(form, parsed.issues)
  }

  showErrorToast(formatMessage?.(parsed.message) ?? parsed.message, parsed.traceId)
  return parsed
}
