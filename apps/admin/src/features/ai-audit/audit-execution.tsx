import {
  approvalLabels,
  approvalTones,
  executionTones,
  executionLabels,
  riskLabels,
} from '@/components/ai-elements/execution-labels'
import { JsonSummary } from '@/components/ai-elements/tool'
import { getToolLabel } from '@/components/ai-elements/tool-result-cards'
import { WriteProposal } from '@/components/ai-elements/write-proposal'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { formatDateTime } from '@/lib/format-date'
import { m } from '@/paraglide/messages.js'
import { FileDiff } from 'lucide-react'
import type { z } from 'zod'

import type { ListAiAuditToolExecutionsOutputSchema } from '@verluma/contract'

export type AuditExecution = z.infer<typeof ListAiAuditToolExecutionsOutputSchema>['items'][number]
export type VisibleAuditExecution = Extract<AuditExecution, { visibility: 'visible' }>

export function AuditLogLinks({
  ids,
  onOpen,
}: {
  readonly ids: readonly string[]
  readonly onOpen: (id: string) => void
}) {
  return (
    <div className="flex flex-wrap gap-1">
      {ids.map((id) => (
        <Button key={id} size="xs" variant="outline" onClick={() => onOpen(id)}>
          <FileDiff aria-hidden />
          <span className="font-mono tabular-nums">{id}</span>
        </Button>
      ))}
    </div>
  )
}

export function AuditExecutionCard({
  execution,
  onOpenLog,
}: {
  readonly execution: VisibleAuditExecution
  readonly onOpenLog: (id: string) => void
}) {
  return (
    <section
      className="min-w-0 space-y-3 rounded-lg border p-3 text-xs"
      aria-label={getToolLabel(execution.toolName)}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{getToolLabel(execution.toolName)}</span>
        <Badge variant="outline">{riskLabels[execution.riskTier]()}</Badge>
        <StatusBadge tone={approvalTones[execution.approvalStatus]}>
          {approvalLabels[execution.approvalStatus]()}
        </StatusBadge>
        <StatusBadge tone={executionTones[execution.executionStatus]}>
          {executionLabels[execution.executionStatus]()}
        </StatusBadge>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{m.ai_audit_execution_id()}</dt>
        <dd className="font-mono wrap-anywhere tabular-nums">{execution.id}</dd>
        <dt className="text-muted-foreground">{m.ai_audit_actor_id()}</dt>
        <dd className="font-mono wrap-anywhere tabular-nums">{execution.actorId}</dd>
        <dt className="text-muted-foreground">{m.ai_audit_created_at()}</dt>
        <dd className="tabular-nums">{formatDateTime(execution.createdAt)}</dd>
        {execution.approvedAt && (
          <>
            <dt className="text-muted-foreground">{m.ai_audit_approved_at()}</dt>
            <dd className="tabular-nums">{formatDateTime(execution.approvedAt)}</dd>
          </>
        )}
      </dl>
      {execution.proposal && <WriteProposal proposal={execution.proposal} />}
      <div>
        {m.ai_approval_frozen_args()}
        <JsonSummary value={execution.argsJson} />
      </div>
      {execution.resultSummary !== null && (
        <div>
          {m.ai_tool_summary()}
          <JsonSummary value={execution.resultSummary} />
        </div>
      )}
      {execution.errorMessage && <p className="text-destructive">{execution.errorMessage}</p>}
      <AuditLogLinks ids={execution.auditLogIds} onOpen={onOpenLog} />
    </section>
  )
}
