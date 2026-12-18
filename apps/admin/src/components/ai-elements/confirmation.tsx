import { Can } from '@/components/can'
import { StatusBadge } from '@/components/status-badge'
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

import {
  approvalLabels,
  approvalTones,
  executionTones,
  executionLabels,
  riskLabels,
} from './execution-labels'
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
  const canDecide = canDecideApproval(card, now)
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
          <StatusBadge tone={approvalTones[expired ? 'expired' : card.approvalStatus]}>
            {approvalLabels[expired ? 'expired' : card.approvalStatus]()}
          </StatusBadge>
          {!pending && (
            <StatusBadge tone={executionTones[card.executionStatus]}>
              {executionLabels[card.executionStatus]()}
            </StatusBadge>
          )}
        </ItemTitle>
        {card.proposal ? (
          <WriteProposal proposal={card.proposal} />
        ) : (
          card.changeSummary && <p>{card.changeSummary}</p>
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
          {canDecide && (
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
              fallback={canDecide ? denied : null}
            >
              <Button
                size="xs"
                disabled={disabled || submitting || !canDecide}
                onClick={() => onDecision('approve-tool')}
              >
                {submitting ? m.ai_approval_submitting() : m.ai_approval_confirm()}
              </Button>
            </Can>
          ) : (
            canDecide && denied
          )}
          <Button
            size="xs"
            variant="outline"
            disabled={disabled || submitting || !canDecide}
            onClick={() => onDecision('reject-tool')}
          >
            {m.ai_approval_reject()}
          </Button>
        </ItemActions>
      )}
    </Item>
  )
}
