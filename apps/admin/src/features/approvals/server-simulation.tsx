import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApprovalSelect } from '@/features/_approval-flow/approval-select'
import { orderSteps } from '@/features/_approval-flow/workflow'
import { stepTitle } from '@/features/_approval-flow/workflow-labels'
import { InboxList } from '@/features/system/notifications/inbox-list'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { useId, useState, type FormEvent } from 'react'

import {
  SimulateApprovalSchema,
  type ApprovalDefinition,
  type ApprovalGraph,
  type ApprovalVersion,
} from '@verluma/contract'

import { nextApprovalCursor } from './queries'

function SimulationForm({ graph, businessType }: { graph: ApprovalGraph; businessType: string }) {
  const inputId = useId()
  const ordered = orderSteps(graph)
  const reviewSteps = ordered.filter((step) => step.config.kind === 'approval')
  const fields = [
    ...new Set(
      graph.steps.flatMap(({ config }) =>
        config.kind === 'condition' ? [config.field ?? 'amount'] : [],
      ),
    ),
  ]
  const simulate = useMutation({
    mutationFn: (input: ReturnType<typeof SimulateApprovalSchema.parse>) =>
      orpcClient.approvals.simulate(input),
    onError: (error) => applyServerError(error),
  })
  const result = simulate.data

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const input = SimulateApprovalSchema.safeParse({
      graph,
      businessType,
      fields: Object.fromEntries(
        fields.map((field) => [field, Number(data.get(`field-${field}`))]),
      ),
      decisions: Object.fromEntries(
        reviewSteps.flatMap(({ id }) => {
          const value = data.get(`decision-${id}`)
          return value === 'approve' || value === 'reject' ? [[id, value]] : []
        }),
      ),
    })
    if (input.success && !simulate.isPending) {
      simulate.mutate(input.data)
    }
  }

  return (
    <form className="space-y-3" onSubmit={submit}>
      {fields.map((field, index) => (
        <div key={field} className="space-y-1.5">
          <Label htmlFor={`${inputId}-field-${index}`}>{field}</Label>
          <Input
            id={`${inputId}-field-${index}`}
            name={`field-${field}`}
            type="number"
            step="any"
            required
          />
        </div>
      ))}
      {reviewSteps.map((step, index) => (
        <div key={step.id} className="space-y-1.5">
          <Label htmlFor={`${inputId}-step-${index}`}>
            {m.approvals_workflow_simulation_decision({ step: stepTitle(step, true) })}
          </Label>
          <ApprovalSelect
            id={`${inputId}-step-${index}`}
            name={`decision-${step.id}`}
            defaultValue=""
            items={[
              { value: '', label: m.approvals_workflow_simulation_wait() },
              { value: 'approve', label: m.approval_flow_approve() },
              { value: 'reject', label: m.approval_flow_reject() },
            ]}
          />
        </div>
      ))}
      <Button type="submit" disabled={simulate.isPending}>
        {m.approval_flow_run()}
      </Button>
      {result && (
        <section aria-live="polite" className="space-y-2 border-t pt-3">
          <p className="font-medium">
            {m.approval_flow_run_result({
              result:
                result.result === 'waiting'
                  ? m.approvals_workflow_simulation_wait()
                  : result.result === 'approved'
                    ? m.approval_flow_approved()
                    : m.approval_flow_rejected(),
            })}
          </p>
          <h3>{m.approval_flow_path()}</h3>
          <ol className="list-decimal space-y-1 ps-5">
            {result.path.map((id) => {
              const step = ordered.find((item) => item.id === id)
              return <li key={id}>{step ? stepTitle(step, true) : id}</li>
            })}
          </ol>
        </section>
      )}
    </form>
  )
}

export function ServerSimulationDialog({
  definition,
  draft,
  onClose,
  draftValid,
}: {
  definition: ApprovalDefinition
  draft: ApprovalGraph
  onClose: () => void
  draftValid: boolean
}) {
  const [showVersions, setShowVersions] = useState(false)
  const [selected, setSelected] = useState<ApprovalVersion | null>(null)
  const versions = useInfiniteQuery({
    ...orpc.approvals.listVersions.infiniteOptions({
      input: (cursor: string | null) => ({
        id: definition.id,
        cursor: cursor ?? undefined,
        limit: 20,
      }),
      initialPageParam: null,
      getNextPageParam: nextApprovalCursor,
    }),
    enabled: showVersions,
  })
  const target = selected
    ? m.approvals_published_version({ version: selected.version })
    : m.approvals_workflow_simulation_draft()
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose()
        }
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.approvals_workflow_simulation()}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground text-xs">
            {m.approvals_workflow_simulation_target()} · {target}
          </span>
          {selected && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setSelected(null)
                setShowVersions(false)
              }}
            >
              {m.approvals_workflow_simulation_draft()}
            </Button>
          )}
          {definition.publishedVersion !== null && (
            <Button
              aria-expanded={showVersions}
              size="xs"
              variant="outline"
              onClick={() => setShowVersions((show) => !show)}
            >
              {m.approvals_workflow_versions()}
            </Button>
          )}
        </div>
        {showVersions && (
          <InboxList
            active
            query={versions}
            emptyLabel={m.approvals_empty_versions()}
            estimatedRowHeight={40}
            renderItem={(version) => (
              <Button
                type="button"
                variant="ghost"
                className="w-full justify-between"
                onClick={() => {
                  setSelected(version)
                  setShowVersions(false)
                }}
              >
                {m.approvals_published_version({ version: version.version })}
                <time
                  dateTime={version.createdAt}
                  className="text-muted-foreground text-xs tabular-nums"
                >
                  {formatDateTime(version.createdAt)}
                </time>
              </Button>
            )}
          />
        )}
        {selected || draftValid ? (
          <SimulationForm
            key={selected?.id ?? 'draft'}
            graph={selected?.graph ?? draft}
            businessType={definition.businessType}
          />
        ) : (
          <p className="text-muted-foreground">{m.approval_flow_run_blocked()}</p>
        )}
      </DialogContent>
    </Dialog>
  )
}
