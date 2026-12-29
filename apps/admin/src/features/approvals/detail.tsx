import { Can } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { getRequestErrorStatus } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { toast } from 'sonner'

import { ApprovalVoteSchema, type ApprovalDetail } from '@verluma/contract'

import {
  approvalBusinessLabel,
  eventLabels,
  executionLabels,
  nodeStatusLabels,
  statusLabels,
  statusTones,
  executionTones,
} from './presentation'
import { invalidateApprovalInstances } from './queries'

type Action = 'approve' | 'reject' | 'withdraw' | 'remind' | 'retry' | 'resubmit'

const actionLabels: Record<Action, () => string> = {
  approve: m.approvals_vote_approve,
  reject: m.approvals_vote_reject,
  withdraw: m.approvals_withdraw,
  remind: m.approvals_remind,
  retry: m.approvals_retry_execution,
  resubmit: m.approvals_resubmit,
}

const successLabels: Record<Action, () => string> = {
  approve: m.approvals_vote_success,
  reject: m.approvals_vote_success,
  withdraw: m.approvals_withdrawn,
  remind: m.approvals_reminded,
  retry: m.approvals_retry_execution_queued,
  resubmit: m.approvals_start_success,
}

type InstanceAction =
  | { kind: 'approve' | 'reject'; input: ReturnType<typeof ApprovalVoteSchema.parse> }
  | { kind: 'remind'; input: { id: string; nodeId: string } }
  | { kind: 'withdraw' | 'retry'; input: { id: string } }
  | {
      kind: 'resubmit'
      input: { businessType: string; businessId: string; resubmissionOf: string }
    }

function runAction(action: InstanceAction) {
  switch (action.kind) {
    case 'approve':
    case 'reject':
      return orpcClient.approvals.vote(action.input)
    case 'remind':
      return orpcClient.approvals.remind(action.input)
    case 'withdraw':
      return orpcClient.approvals.withdraw(action.input)
    case 'retry':
      return orpcClient.approvals.retry(action.input)
    case 'resubmit':
      return orpcClient.approvals.start(action.input)
  }
}

// 确认状态和入口一起挂载，权限或节点状态变化导致入口消失时一并丢弃。
function ConfirmAction({
  action,
  pending,
  onConfirm,
}: {
  action: 'withdraw' | 'resubmit'
  pending: boolean
  onConfirm: () => void
}) {
  const [open, setOpen] = useState(false)
  const label = actionLabels[action]()
  return (
    <>
      <Button variant="outline" disabled={pending} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={label}
        confirmText={label}
        desc={
          action === 'withdraw' ? m.approvals_withdraw_confirm() : m.approvals_resubmit_confirm()
        }
        destructive={action === 'withdraw'}
        disabled={pending}
        handleConfirm={() => {
          setOpen(false)
          onConfirm()
        }}
      />
    </>
  )
}

function InstanceHistory({ detail }: { detail: ApprovalDetail }) {
  const facts = [
    { label: m.approvals_applicant(), value: detail.applicantId },
    { label: m.approvals_business_type(), value: approvalBusinessLabel(detail.businessType) },
    { label: m.approvals_business_id(), value: detail.businessId },
    { label: m.approvals_business_version(), value: detail.businessVersion },
    { label: m.approvals_created_at(), value: formatDateTime(detail.createdAt) },
  ]
  const nodes = new Map(detail.nodes.map((node) => [node.id, node]))
  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <StatusBadge tone={statusTones[detail.status]}>
            {statusLabels[detail.status]()}
          </StatusBadge>
          <StatusBadge tone={executionTones[detail.executionStatus]}>
            {executionLabels[detail.executionStatus]()}
          </StatusBadge>
        </div>
        <p className="text-sm wrap-break-word">{detail.summary}</p>
        {detail.executionError && (
          <p className="text-destructive text-sm wrap-break-word">{detail.executionError}</p>
        )}
        {detail.resubmissionOf && (
          <p className="text-muted-foreground text-xs wrap-break-word">
            {m.approvals_resubmission_of({ id: detail.resubmissionOf })}
          </p>
        )}
      </div>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {facts.map(({ label, value }) => (
          <div key={label}>
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="wrap-break-word tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <section className="space-y-2 border-t pt-4">
        <h3 className="font-medium">{m.approvals_node_history()}</h3>
        {!detail.nodes.length && detail.status === 'pending' && (
          <p className="text-muted-foreground text-xs">{m.approvals_node_no_events()}</p>
        )}
        {detail.nodes.map((node) => (
          <div key={node.id} className="space-y-2 rounded-lg border p-3">
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 text-sm font-medium wrap-break-word">
                {node.title || node.stepId}
              </p>
              <StatusBadge tone={node.status === 'active' ? 'info' : statusTones[node.status]}>
                {nodeStatusLabels[node.status]()}
              </StatusBadge>
            </div>
            <div className="text-muted-foreground flex flex-wrap gap-x-2 text-xs tabular-nums">
              <span>{m.approvals_node_quorum({ count: node.quorum })}</span>
              <span>{m.approvals_node_deadline({ date: formatDateTime(node.deadlineAt) })}</span>
            </div>
            {node.assignees.length > 0 && (
              <p className="text-muted-foreground text-xs wrap-break-word">
                {m.approvals_node_people()} · {node.assignees.join(', ')}
              </p>
            )}
            {node.votes.length > 0 && (
              <ul className="space-y-1">
                {node.votes.map((vote) => (
                  <li key={vote.userId} className="text-xs wrap-break-word">
                    {vote.userId} ·{' '}
                    {vote.decision === 'approve'
                      ? m.approval_flow_approve()
                      : m.approval_flow_reject()}
                    {vote.reason && <p className="text-muted-foreground">{vote.reason}</p>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </section>
      {detail.events.length > 0 && (
        <section className="space-y-2 border-t pt-4">
          <h3 className="font-medium">{m.approvals_events()}</h3>
          <ol className="space-y-2">
            {detail.events.map((event) => (
              <li key={event.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                <span>{eventLabels[event.kind]()}</span>
                {event.nodeId && (
                  <span className="text-muted-foreground text-xs">
                    {nodes.get(event.nodeId)?.title}
                  </span>
                )}
                {event.actorId && (
                  <span className="text-muted-foreground text-xs wrap-anywhere">
                    {event.actorId}
                  </span>
                )}
                <time
                  dateTime={event.createdAt}
                  className="text-muted-foreground text-xs tabular-nums"
                >
                  {formatDateTime(event.createdAt)}
                </time>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  )
}

function VoteForm({
  id,
  nodeId,
  pending,
  onVote,
}: {
  id: string
  nodeId: string
  pending: boolean
  onVote: (action: Extract<InstanceAction, { kind: 'approve' | 'reject' }>) => void
}) {
  const reasonId = useId()
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState(false)
  function vote(decision: 'approve' | 'reject') {
    const parsed = ApprovalVoteSchema.safeParse({
      id,
      nodeId,
      decision,
      reason: reason.trim() || undefined,
    })
    if (parsed.success) {
      onVote({ kind: decision, input: parsed.data })
    } else {
      setReasonError(true)
    }
  }

  return (
    <div className="space-y-2">
      <Label htmlFor={reasonId}>{m.approvals_vote_reason()}</Label>
      <Textarea
        id={reasonId}
        aria-invalid={reasonError}
        aria-describedby={reasonError ? `${reasonId}-error` : undefined}
        maxLength={1000}
        value={reason}
        onChange={(event) => {
          setReason(event.target.value)
          setReasonError(false)
        }}
      />
      {reasonError && (
        <p className="text-destructive text-xs" id={`${reasonId}-error`}>
          {m.approvals_vote_reason_required()}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={pending} onClick={() => vote('approve')}>
          {actionLabels.approve()}
        </Button>
        <Button variant="outline" disabled={pending} onClick={() => vote('reject')}>
          {actionLabels.reject()}
        </Button>
      </div>
    </div>
  )
}

export function ApprovalDetailDrawer({
  id,
  onClose,
  onResubmit,
}: {
  id: string
  onClose: () => void
  onResubmit: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const detailOptions = orpc.approvals.detail.queryOptions({ input: { id } })
  const query = useQuery({
    ...detailOptions,
    refetchInterval: ({ state }) =>
      state.status === 'success' &&
      (state.data?.status === 'pending' || state.data?.executionStatus === 'pending')
        ? 10_000
        : false,
  })
  // 重新读取失败时缓存仍可能保留旧详情和写权限，不能继续展示或提交。
  const detail = query.isSuccess ? query.data : undefined
  const currentNodeId = detail?.currentNodeId
  const mutation = useMutation({
    mutationFn: runAction,
    onSuccess: ({ id: updatedId }, action) => {
      invalidateApprovalInstances(queryClient)
      toast.success(successLabels[action.kind]())
      if (action.kind === 'resubmit') {
        onResubmit(updatedId)
      }
    },
    onSettled: (_, error) => {
      // 保留全局错误提示和 403 权限刷新，立即清掉该实例的旧操作。
      const status = getRequestErrorStatus(error)
      if (status === 403 || status === 404) {
        void queryClient.resetQueries({ queryKey: detailOptions.queryKey, exact: true })
      }
    },
  })

  const footer = detail && (
    <div className="space-y-3">
      {detail.canVote && currentNodeId && (
        <Can permission="approval:vote">
          <VoteForm
            key={currentNodeId}
            id={id}
            nodeId={currentNodeId}
            pending={mutation.isPending}
            onVote={mutation.mutate}
          />
        </Can>
      )}
      <div className="flex flex-wrap gap-2">
        {detail.canRemind && currentNodeId && (
          <Can permission="approval:read">
            <Button
              variant="outline"
              disabled={mutation.isPending}
              onClick={() =>
                mutation.mutate({ kind: 'remind', input: { id, nodeId: currentNodeId } })
              }
            >
              {actionLabels.remind()}
            </Button>
          </Can>
        )}
        {detail.canWithdraw && (
          <Can permission="approval:read">
            <ConfirmAction
              key={currentNodeId}
              action="withdraw"
              pending={mutation.isPending}
              onConfirm={() => mutation.mutate({ kind: 'withdraw', input: { id } })}
            />
          </Can>
        )}
        {detail.canRetry && (
          <Can permission="approval:retry">
            <Button
              variant="outline"
              disabled={mutation.isPending}
              onClick={() => mutation.mutate({ kind: 'retry', input: { id } })}
            >
              {actionLabels.retry()}
            </Button>
          </Can>
        )}
        {detail.canResubmit && (
          <Can permission="approval:start">
            <ConfirmAction
              action="resubmit"
              pending={mutation.isPending}
              onConfirm={() =>
                mutation.mutate({
                  kind: 'resubmit',
                  input: {
                    businessType: detail.businessType,
                    businessId: detail.businessId,
                    resubmissionOf: id,
                  },
                })
              }
            />
          </Can>
        )}
      </div>
    </div>
  )

  return (
    <DetailDrawerShell
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) {
          onClose()
        }
      }}
      title={m.approvals_instance_detail()}
      description={
        detail &&
        `${detail.definitionName} · ${m.approvals_published_version({ version: detail.version })}`
      }
      isLoading={query.isPending || (query.isError && query.isFetching)}
      isError={query.isError}
      onRetry={() => void query.refetch()}
      footer={footer}
    >
      {detail && <InstanceHistory detail={detail} />}
    </DetailDrawerShell>
  )
}
