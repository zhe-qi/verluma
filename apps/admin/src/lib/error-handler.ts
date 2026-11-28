import { ORPCError } from '@orpc/client'
import { toast } from 'sonner'

import {
  ALL_ERROR_STATUS_MAP,
  type ErrorData,
  type ErrorIssue,
  INFRA_ERROR_CATALOG,
} from '@verluma/contract/errors'

type ServerErrorPayload = Partial<ErrorData> & {
  readonly status?: number
  readonly code?: string
  readonly message: string
}

const INFRA_STATUS_MAP: Readonly<Record<number, string>> = {
  413: INFRA_ERROR_CATALOG.PAYLOAD_TOO_LARGE.message,
  502: INFRA_ERROR_CATALOG.BAD_GATEWAY.message,
  503: INFRA_ERROR_CATALOG.SERVICE_UNAVAILABLE.message,
  504: INFRA_ERROR_CATALOG.GATEWAY_TIMEOUT.message,
}

export function getKnownErrorStatus(code: string): number | undefined {
  return Object.hasOwn(ALL_ERROR_STATUS_MAP, code)
    ? ALL_ERROR_STATUS_MAP[code as keyof typeof ALL_ERROR_STATUS_MAP]
    : undefined
}

function extractServerError(error: unknown): ServerErrorPayload {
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
    const rawStatus = (error as { readonly status?: unknown }).status
    const status = typeof rawStatus === 'number' ? rawStatus : getKnownErrorStatus(error.code)
    const infraMessage = status ? INFRA_STATUS_MAP[status] : undefined

    return {
      status,
      code: error.code,
      message: infraMessage ?? (error.message || '请求处理失败，请稍后重试'),
      traceId,
      issues,
    }
  }

  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>
    const status = typeof record.status === 'number' ? record.status : undefined
    if (status === 204) {
      return { status, message: '暂无更新内容' }
    }
    if (status && INFRA_STATUS_MAP[status]) {
      return {
        status,
        message: INFRA_STATUS_MAP[status],
        traceId: typeof record.traceId === 'string' ? record.traceId : undefined,
      }
    }
    if (typeof record.message === 'string' && record.message.length > 0) {
      return {
        status,
        code: typeof record.code === 'string' ? record.code : undefined,
        message: record.message,
        traceId: typeof record.traceId === 'string' ? record.traceId : undefined,
        issues: Array.isArray(record.issues) ? (record.issues as ErrorIssue[]) : undefined,
      }
    }
  }

  if (error instanceof Error && error.message.length > 0) {
    return { message: error.message }
  }

  return { message: '操作失败，请稍后重试' }
}

function showErrorToast(message: string, traceId?: string): void {
  if (!traceId) {
    toast.error(message)
    return
  }

  toast.error(message, {
    description: `追踪标识：${traceId}`,
    action: {
      label: '复制 TraceId',
      onClick: () => {
        // 浏览器可能未提供剪贴板，访问或写入失败都由同一个错误提示处理。
        void Promise.resolve()
          .then(() => navigator.clipboard.writeText(traceId))
          .then(
            () => toast.success('已复制 TraceId'),
            () => toast.error('复制失败，请手动复制追踪标识'),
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

export function applyServerError(error: unknown, form?: unknown): ServerErrorPayload {
  const parsed = extractServerError(error)

  if (form && parsed.issues && parsed.issues.length > 0) {
    applyIssuesToForm(form, parsed.issues)
  }

  showErrorToast(parsed.message, parsed.traceId)
  return parsed
}

/** 兼容现有全局 QueryCache / MutationCache 的错误入口 */
export function handleServerError(error: unknown): void {
  applyServerError(error)
}
