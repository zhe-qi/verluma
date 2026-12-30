import { AiAuditSource } from '@/app/modules/ai.gen'
import { Can } from '@/components/can'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@/components/ui/code-block'
import type { DetailNavigation } from '@/hooks/use-linked-detail-drawer'
import { getRequestErrorStatus } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { computeSnapshotDiff } from '@/lib/snapshot-diff'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'

import type { AuditLog } from '@verluma/contract'

interface AuditLogDrawerProps {
  readonly logId: string | undefined
  readonly navigation?: DetailNavigation
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete?: (open: boolean) => void
  readonly trace?: ReactNode
  readonly keepMounted?: boolean
  readonly showAiSource?: boolean
}

export function AuditLogDetailDrawer(props: AuditLogDrawerProps) {
  return (
    <Can permission="audit:read">
      {({ allowed }) => <AuditLogDrawer {...props} allowed={allowed} />}
    </Can>
  )
}

function AuditLogDrawer({
  logId,
  navigation,
  open,
  onOpenChange,
  onOpenChangeComplete,
  trace,
  keepMounted,
  showAiSource = true,
  allowed,
}: AuditLogDrawerProps & { readonly allowed: boolean }) {
  const query = useQuery({
    ...orpc.auditLogs.getById.queryOptions({ input: { id: logId ?? '' } }),
    enabled: Boolean(open && logId && allowed),
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const status = getRequestErrorStatus(query.error)
  const denied = !allowed || status === 403 || status === 404
  const log = allowed && !query.isError ? query.data : undefined

  return (
    <DetailDrawerShell
      navigation={navigation}
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      contentClassName="sm:max-w-5xl"
      title={m.audit_logs_drawer_title()}
      description={
        trace ??
        (log && (
          <>
            {m.audit_logs_trace_id_label()}
            <code className="inline-block max-w-full wrap-anywhere tabular-nums">
              {log.traceId}
            </code>
          </>
        ))
      }
      keepMounted={keepMounted}
      isLoading={allowed && query.isFetching}
      isError={denied || query.isError}
      errorMessage={denied ? m.ai_audit_log_denied() : undefined}
      onRetry={denied ? undefined : () => void query.refetch()}
    >
      {log && <AuditLogSnapshot log={log} />}
      {log && open && showAiSource && <AiAuditSource auditLogId={log.id} />}
    </DetailDrawerShell>
  )
}

function AuditLogSnapshot({ log }: { readonly log: AuditLog }) {
  const snapshotDiff = computeSnapshotDiff(log.beforeSnapshot, log.afterSnapshot)
  return (
    <div className="space-y-5">
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <div className="min-w-0">
            <span className="text-muted-foreground text-xs">
              {m.audit_logs_detail_action_resource()}
            </span>
            <h3 className="mt-1 font-mono text-base font-semibold wrap-anywhere">
              {log.action}{' '}
              <span className="text-muted-foreground font-normal">· {log.resourceType}</span>
            </h3>
          </div>
          <time dateTime={log.createdAt} className="text-muted-foreground text-xs tabular-nums">
            {formatDateTime(log.createdAt)}
          </time>
        </div>
        <dl className="border-border bg-muted/30 grid gap-3 rounded-lg border p-4 text-xs sm:grid-cols-[1fr_1fr_2fr]">
          <div>
            <dt className="text-muted-foreground">{m.audit_logs_detail_actor()}</dt>
            <dd className="mt-1 font-medium wrap-anywhere">{log.actorName}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{m.audit_logs_detail_source_ip()}</dt>
            <dd className="mt-1 font-mono wrap-anywhere">{log.ipAddress ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{m.audit_logs_detail_resource_id()}</dt>
            <dd className="mt-1 font-mono wrap-anywhere">{log.resourceId ?? '—'}</dd>
          </div>
        </dl>
      </div>

      <div className="text-muted-foreground text-xs">
        {snapshotDiff.removedCount === 0 && snapshotDiff.addedCount === 0
          ? m.audit_logs_diff_identical()
          : m.audit_logs_diff_summary({
              removed: snapshotDiff.removedCount,
              added: snapshotDiff.addedCount,
            })}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <CodeBlock>
          <CodeBlockHeader>
            <CodeBlockTitle>{m.audit_logs_before()}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={snapshotDiff.beforeText} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent lineNumbers wrap className="max-h-96">
            {snapshotDiff.before.map((line, index) => (
              <CodeBlockLine
                key={index}
                variant={line.changed ? 'removed' : 'default'}
                className={line.changed ? 'bg-muted/60 after:text-foreground' : undefined}
              >
                {line.text}
              </CodeBlockLine>
            ))}
          </CodeBlockContent>
        </CodeBlock>
        <CodeBlock>
          <CodeBlockHeader>
            <CodeBlockTitle>{m.audit_logs_after()}</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={snapshotDiff.afterText} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent lineNumbers wrap className="max-h-96">
            {snapshotDiff.after.map((line, index) => (
              <CodeBlockLine
                key={index}
                variant={line.changed ? 'added' : 'default'}
                className={line.changed ? 'bg-primary/10 after:text-primary' : undefined}
              >
                {line.text}
              </CodeBlockLine>
            ))}
          </CodeBlockContent>
        </CodeBlock>
      </div>
    </div>
  )
}
