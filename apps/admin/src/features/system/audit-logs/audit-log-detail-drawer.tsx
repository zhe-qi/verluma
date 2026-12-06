import { getToolLabel } from '@/components/ai-elements/tool-result-cards'
import { Can } from '@/components/can'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { buttonVariants } from '@/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '@/components/ui/code-block'
import { getRequestErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { computeSnapshotDiff } from '@/lib/snapshot-diff'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'

import type { AuditLog } from '@verluma/contract'

interface AuditLogDrawerProps {
  readonly logId: string | undefined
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
            <code className="inline-block tabular-nums">{log.traceId}</code>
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
      {log && open && showAiSource && (
        <Can permission="ai:audit:read">
          <AiAuditSource auditLogId={log.id} />
        </Can>
      )}
    </DetailDrawerShell>
  )
}

function AiAuditSource({ auditLogId }: { readonly auditLogId: string }) {
  const query = useQuery({
    ...orpc.ai.listAuditToolExecutions.queryOptions({
      input: { auditLogId, page: 1, pageSize: 20 },
    }),
    staleTime: 0,
  })
  if (!query.isSuccess || query.isFetching) {
    return null
  }
  const sources = query.data.items.filter(
    (item) => item.visibility === 'visible' && item.auditLogIds.includes(auditLogId),
  )
  if (!sources.length) {
    return null
  }
  return (
    <section className="mt-5 space-y-2 border-t pt-4">
      <h3 className="text-sm font-medium">{m.ai_audit_source()}</h3>
      {sources.map(
        (execution) =>
          execution.visibility === 'visible' && (
            <Link
              key={execution.id}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              to="/audit/ai"
              search={{
                conversationId: execution.conversationId,
                executionId: execution.id,
                auditLogId,
              }}
            >
              {m.ai_audit_open_source({ tool: getToolLabel(execution.toolName) })}
            </Link>
          ),
      )}
    </section>
  )
}

function AuditLogSnapshot({ log }: { readonly log: AuditLog }) {
  const snapshotDiff = computeSnapshotDiff(log.beforeSnapshot, log.afterSnapshot)
  return (
    <div className="space-y-5">
      <dl className="border-border bg-muted/30 grid grid-cols-2 gap-y-2 rounded-lg border p-3 text-xs">
        <dt className="text-muted-foreground">{m.audit_logs_detail_actor()}</dt>
        <dd className="font-medium">{log.actorName}</dd>
        <dt className="text-muted-foreground">{m.audit_logs_detail_action_resource()}</dt>
        <dd className="font-mono">
          {log.action} · {log.resourceType}
        </dd>
        <dt className="text-muted-foreground">{m.audit_logs_detail_resource_id()}</dt>
        <dd className="font-mono tabular-nums">{log.resourceId ?? '—'}</dd>
        <dt className="text-muted-foreground">{m.audit_logs_detail_source_ip()}</dt>
        <dd className="font-mono tabular-nums">{log.ipAddress ?? '—'}</dd>
      </dl>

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
              <CodeBlockLine key={index} variant={line.changed ? 'removed' : 'default'}>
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
              <CodeBlockLine key={index} variant={line.changed ? 'added' : 'default'}>
                {line.text}
              </CodeBlockLine>
            ))}
          </CodeBlockContent>
        </CodeBlock>
      </div>
    </div>
  )
}
