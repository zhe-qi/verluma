import { match } from 'ts-pattern'

import type { WebhookEventStatus } from '@verluma/contract/enums'
import { ERROR_CATALOG } from '@verluma/contract/errors'

/** Webhook 手工重放允许的源状态（仅失败或滞留未处理可重放） */
export const WEBHOOK_REPLAY_ALLOWED_STATUSES = ['failed', 'received'] as const

/** Webhook 重放判定结果：`allow` 放行派发，`conflict` 携带现状交由壳层映射 409。 */
export type WebhookReplayDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'conflict'; readonly currentStatus: 'processed' | 'processing' }

/** 纯函数核心：按状态机判定 Webhook 事件是否允许手工重放，`.exhaustive()` 保证 4 状态全覆盖。 */
export function decideWebhookReplay(status: WebhookEventStatus): WebhookReplayDecision {
  return match(status)
    .with(...WEBHOOK_REPLAY_ALLOWED_STATUSES, () => ({ kind: 'allow' as const }))
    .with('processing', 'processed', (currentStatus) => ({
      kind: 'conflict' as const,
      currentStatus,
    }))
    .exhaustive()
}

export const WEBHOOK_PROCESSING_TIMEOUT_ERROR = 'Webhook 处理超时，已达到自动重试上限'
export const WEBHOOK_PROCESSING_RETRY_ERROR = 'Webhook 处理超时，等待重试'
export const WEBHOOK_PROCESSING_ERROR = 'Webhook 业务处理失败，请查看服务端日志'

const SAFE_WEBHOOK_ERROR_MESSAGES = new Set([
  WEBHOOK_PROCESSING_TIMEOUT_ERROR,
  WEBHOOK_PROCESSING_RETRY_ERROR,
  WEBHOOK_PROCESSING_ERROR,
])
const SAFE_WEBHOOK_ERROR_CODES = new Set(
  Object.keys(ERROR_CATALOG).map((code) => `[${code}] 业务处理失败`),
)

/** 读端兜底脱敏：仅透传已知安全错误摘要与超时标记，拦截历史遗留原始堆栈或诊断原文。 */
export function sanitizeWebhookDisplayError(lastError: string | null): string | null {
  if (lastError === null) {
    return null
  }
  if (SAFE_WEBHOOK_ERROR_MESSAGES.has(lastError) || SAFE_WEBHOOK_ERROR_CODES.has(lastError)) {
    return lastError
  }
  return WEBHOOK_PROCESSING_ERROR
}
