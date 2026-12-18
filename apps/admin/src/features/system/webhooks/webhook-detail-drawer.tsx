import { Can } from '@/components/can'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from '@/components/ui/code-block'
import type { DetailNavigation } from '@/hooks/use-linked-detail-drawer'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, RotateCcw } from 'lucide-react'

import { type WebhookEventSummary } from '@verluma/contract'

import { describeProvider, isReplayable, WEBHOOK_STATUS_META } from './webhook-meta'

interface WebhookDetailDrawerProps {
  readonly navigation?: DetailNavigation
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete: (open: boolean) => void
  readonly eventId: string | null
  readonly onRequestReplay: (event: WebhookEventSummary) => void
}

/**
 * Webhook 事件详情抽屉：按选中事件 ID 拉取完整载荷，展示基础元数据、失败原因堆栈与原始 JSON，
 * 并在底部按当前状态提供受权限保护的手工重放快捷入口。
 */
export function WebhookDetailDrawer({
  navigation,
  open,
  onOpenChange,
  onOpenChangeComplete,
  eventId,
  onRequestReplay,
}: WebhookDetailDrawerProps) {
  const detailQuery = useQuery({
    ...orpc.ops.getWebhookEventById.queryOptions({
      input: { id: eventId ?? '' },
    }),
    enabled: Boolean(eventId),
  })

  const detail = detailQuery.data
  const payloadText = detail ? JSON.stringify(detail.payload, null, 2) : ''
  const statusMeta = detail ? WEBHOOK_STATUS_META[detail.status] : null

  const footer =
    detail && statusMeta ? (
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        <Can permission="ops:write">
          {isReplayable(detail.status) && (
            <Button size="sm" onClick={() => onRequestReplay(detail)}>
              <RotateCcw className="size-3.5" />
              {m.webhooks_detail_replay()}
            </Button>
          )}
        </Can>
      </div>
    ) : undefined

  return (
    <DetailDrawerShell
      navigation={navigation}
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      contentClassName="sm:max-w-2xl"
      title={m.webhooks_detail_title()}
      description={
        detail
          ? m.webhooks_detail_desc({ provider: detail.provider, eventId: detail.eventId })
          : undefined
      }
      isLoading={Boolean(eventId) && detailQuery.isLoading}
      isError={detailQuery.isError}
      errorMessage={m.webhooks_detail_load_failed()}
      onRetry={() => void detailQuery.refetch()}
      footer={footer}
    >
      {detail && statusMeta && (
        <div className="space-y-5">
          <dl className="border-border bg-muted/30 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-lg border p-3 text-xs">
            <dt className="text-muted-foreground">{m.webhooks_detail_record_id()}</dt>
            <dd className="font-mono break-all tabular-nums">{detail.id}</dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_provider()}</dt>
            <dd className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">{describeProvider(detail.provider)}</Badge>
              <code className="text-muted-foreground text-[0.6875rem]">{detail.provider}</code>
            </dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_merchant()}</dt>
            <dd className="font-mono break-all">{detail.merchantAccount}</dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_event_id()}</dt>
            <dd className="font-mono break-all tabular-nums">{detail.eventId}</dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_status()}</dt>
            <dd>
              <StatusBadge tone={statusMeta.tone}>{statusMeta.label()}</StatusBadge>
            </dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_attempts()}</dt>
            <dd className="tabular-nums">
              {m.webhooks_detail_attempts_value({ count: detail.attempts })}
            </dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_received_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(detail.receivedAt)}</dd>

            <dt className="text-muted-foreground">{m.webhooks_detail_processed_at()}</dt>
            <dd className="tabular-nums">
              {detail.processedAt ? formatDateTime(detail.processedAt) : '—'}
            </dd>
          </dl>

          {detail.lastError && (
            <div className="border-destructive/30 bg-destructive/10 space-y-1.5 rounded-lg border p-3">
              <p className="text-destructive flex items-center gap-1.5 text-xs font-medium">
                <AlertTriangle className="size-3.5" />
                {m.webhooks_detail_last_error()}
              </p>
              <pre className="text-destructive font-mono text-xs break-words whitespace-pre-wrap">
                {detail.lastError}
              </pre>
            </div>
          )}

          <CodeBlock>
            <CodeBlockHeader>
              <CodeBlockTitle>{m.webhooks_detail_payload_title()}</CodeBlockTitle>
              <CodeBlockActions>
                <CodeBlockCopyButton value={payloadText} />
              </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockContent lineNumbers wrap className="max-h-96">
              {payloadText}
            </CodeBlockContent>
          </CodeBlock>
        </div>
      )}
    </DetailDrawerShell>
  )
}
