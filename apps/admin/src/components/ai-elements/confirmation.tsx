import { Can } from '@/components/can'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item'
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import {
  canDecideApproval,
  getApprovalPermission,
  isPendingApproval,
  type ApprovalCard,
  type ApprovalTrigger,
} from '@/features/ai/approval'
import { m } from '@/paraglide/messages.js'
import { ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

import { approvalLabels, executionLabels, riskLabels } from './execution-labels'
import { JsonSummary } from './tool'
import { getToolLabel } from './tool-result-cards'
import { WriteProposal } from './write-proposal'

export function Confirmation({
  card,
  disabled,
  submitting,
  onDecision,
}: {
  readonly card: ApprovalCard
  readonly disabled: boolean
  readonly submitting: boolean
  readonly onDecision: (trigger: ApprovalTrigger) => void
}) {
  const pending = isPendingApproval(card)
  const expiresAt = card.expiresAt
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!pending || !expiresAt) {
      return
    }
    const deadline = Date.parse(expiresAt)
    const tick = () => {
      const current = Date.now()
      setNow(current)
      if (current >= deadline) {
        window.clearInterval(timer)
      }
    }
    const timer = window.setInterval(tick, 1000)
    tick()
    return () => window.clearInterval(timer)
  }, [expiresAt, pending])

  const remaining = expiresAt ? Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000)) : 0
  const expired = card.approvalStatus === 'expired' || (pending && remaining === 0)
  const canApprove = canDecideApproval(card, 'approve-tool', now)
  const canReject = canDecideApproval(card, 'reject-tool', now)
  const legacyNotice = card.legacyPendingNotice?.trim()
  const permission = getApprovalPermission(card.toolName)
  const denied = <p className="text-muted-foreground">{m.ai_approval_permission_denied()}</p>

  return (
    <Item
      variant="outline"
      size="sm"
      render={<section aria-label={getToolLabel(card.toolName)} />}
      className="bg-card relative min-w-0 items-start gap-2 text-xs"
    >
      <ItemMedia variant="icon" className="text-muted-foreground absolute end-3 top-3">
        <ShieldAlert aria-hidden />
      </ItemMedia>
      <ItemContent className="min-w-0 text-xs">
        <ItemTitle className="max-w-full flex-wrap pe-6">
          {getToolLabel(card.toolName)}
          <Badge variant="outline">{riskLabels.write()}</Badge>
          <Badge variant={card.executionStatus === 'failed' ? 'destructive' : 'secondary'}>
            {approvalLabels[expired ? 'expired' : card.approvalStatus]()}
          </Badge>
          {!pending && <Badge variant="outline">{executionLabels[card.executionStatus]()}</Badge>}
        </ItemTitle>
        {card.proposal ? (
          <WriteProposal proposal={card.proposal} />
        ) : (
          card.changeSummary && <p>{card.changeSummary}</p>
        )}
        {pending && !expired && card.legacyPendingNotice !== undefined && (
          <p role="status" className="bg-warning/10 rounded px-2 py-1.5 font-medium wrap-anywhere">
            {legacyNotice && legacyNotice !== '该审批单来自旧版本，请重新发起'
              ? legacyNotice
              : m.ai_approval_legacy_pending()}
          </p>
        )}
        {pending && card.args === null && (
          <p className="text-muted-foreground">{m.ai_approval_args_hidden()}</p>
        )}
        {card.args !== null && (
          <Trace>
            <TraceCollapsible>
              <TraceCollapsibleTrigger>
                <TraceLine className="text-xs">
                  <TraceTitle>{m.ai_approval_frozen_args()}</TraceTitle>
                </TraceLine>
              </TraceCollapsibleTrigger>
              <TraceCollapsibleContent>
                <JsonSummary value={card.args} />
              </TraceCollapsibleContent>
            </TraceCollapsible>
          </Trace>
        )}
        {card.result !== null && (
          <div>
            {m.ai_tool_summary()}
            <JsonSummary value={card.result} />
          </div>
        )}
        {card.executionStatus === 'failed' && card.result === null && (
          <p>{m.ai_execution_failed()}</p>
        )}
      </ItemContent>
      {pending && (
        <ItemActions className="w-full flex-wrap">
          {canReject && (
            <span className="text-muted-foreground me-auto tabular-nums">
              {m.ai_approval_remaining({
                time: `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`,
              })}
            </span>
          )}
          {permission ? (
            <Can
              permission={['ai:mutate', permission]}
              mode="all"
              fallback={canApprove ? denied : null}
            >
              <Button
                size="xs"
                disabled={disabled || submitting || !canApprove}
                onClick={() => onDecision('approve-tool')}
              >
                {submitting ? m.ai_approval_submitting() : m.ai_approval_confirm()}
              </Button>
            </Can>
          ) : (
            canApprove && denied
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={disabled || submitting || !canReject}
            onClick={() => onDecision('reject-tool')}
          >
            {m.ai_approval_reject()}
          </Button>
        </ItemActions>
      )}
    </Item>
  )
}
