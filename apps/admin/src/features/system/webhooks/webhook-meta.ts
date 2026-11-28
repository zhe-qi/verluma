import { WEBHOOK_EVENT_STATUSES, type WebhookEventStatus } from '@verluma/contract'

/** 徽章配色变体：限定为 `Badge` 组件已支持的语义变体，禁止硬编码颜色。 */
type WebhookBadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline'

interface WebhookStatusMetaEntry {
  readonly label: string
  readonly badgeVariant: WebhookBadgeVariant
}

interface WebhookFilterOption<TValue extends string> {
  readonly value: TValue
  readonly label: string
}

/** Webhook 事件状态中文标签与徽章变体（编译期完备，枚举新增字段会强制补齐）。 */
export const WEBHOOK_STATUS_META: Record<WebhookEventStatus, WebhookStatusMetaEntry> = {
  received: { label: '已接收', badgeVariant: 'outline' },
  processing: { label: '处理中', badgeVariant: 'default' },
  processed: { label: '已完成', badgeVariant: 'secondary' },
  failed: { label: '失败', badgeVariant: 'destructive' },
}

/** Webhook 状态筛选选项：由枚举真理源投影，供列表筛选复用。 */
export const WEBHOOK_STATUS_OPTIONS: readonly WebhookFilterOption<WebhookEventStatus>[] =
  WEBHOOK_EVENT_STATUSES.map((value) => ({
    value,
    label: WEBHOOK_STATUS_META[value].label,
  }))

/** 常用第三方回调渠道：用于筛选下拉与徽章中文备注，未知渠道回退展示原始标识。 */
const COMMON_WEBHOOK_PROVIDERS = ['stripe', 'wechat_pay', 'github', 'feishu'] as const

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  stripe: 'Stripe',
  wechat_pay: '微信支付',
  github: 'GitHub',
  feishu: '飞书',
}

/** 将渠道标识映射为中文备注，未知渠道原样返回。 */
export function describeProvider(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider
}

/** 渠道筛选选项：基于常用渠道清单投影。 */
export const WEBHOOK_PROVIDER_OPTIONS: readonly WebhookFilterOption<string>[] =
  COMMON_WEBHOOK_PROVIDERS.map((value) => ({
    value,
    label: describeProvider(value),
  }))

/** 仅失败（failed）或滞留待处理（received）的事件允许手工重放。 */
export function isReplayable(status: WebhookEventStatus): boolean {
  return status === 'failed' || status === 'received'
}
