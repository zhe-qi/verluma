import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { m } from '@/paraglide/messages.js'
import { useId, useRef, useState } from 'react'

import {
  approvalReviewers,
  readWorkflow,
  validateWorkflow,
  type Step,
  type Transition,
  type Workflow,
  type WorkflowCapabilities,
} from './workflow'
import { compareWorkflows } from './workflow-diff'
import {
  branchLabel,
  formatAmount,
  kindLabels,
  resultLabels,
  reviewerLabel,
  roleLabel,
  stepTitle,
} from './workflow-labels'

const MAX_FILE_BYTES = 256 * 1024

type ImportState =
  | { status: 'empty' | 'loading' | 'invalid' | 'tooLarge' }
  | { status: 'ready'; draft: Workflow }

export function downloadWorkflow(workflow: Workflow) {
  const blob = new Blob([JSON.stringify(workflow, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'approval-flow.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

function changeLabel<T>(before: T | undefined, after: T | undefined) {
  return before
    ? after
      ? m.approval_flow_diff_updated()
      : m.approval_flow_diff_removed()
    : m.approval_flow_diff_added()
}

function stepSummary(step: Step, showPosition: boolean, live: boolean) {
  const { config, position } = step
  const details = [stepTitle(step, live), kindLabels[config.kind]()]
  if (config.kind === 'approval') {
    const assignment = config.assignment
    switch (assignment.kind) {
      case 'role':
        details.push(m.approval_flow_by_role(), roleLabel(config.role))
        break
      case 'people':
        details.push(m.approval_flow_by_people(), ...assignment.ids.map(reviewerLabel))
        if (!live) {
          details.push(roleLabel(config.role))
        }
        break
      case 'organizationLeader':
        details.push(m.approvals_workflow_leader())
        break
    }
    details.push(
      live
        ? m.approvals_node_quorum({ count: config.quorum })
        : m.approval_flow_quorum_rule({
            count: approvalReviewers(config).length,
            required: config.quorum,
          }),
    )
    if (live) {
      details.push(m.approvals_workflow_timeout_value({ minutes: config.timeoutMinutes ?? 1440 }))
    }
  }
  if (config.kind === 'condition') {
    details.push(
      live
        ? `${config.field ?? 'amount'} ≥ ${config.threshold}`
        : m.approval_flow_threshold_summary({ amount: formatAmount(config.threshold) }),
    )
  }
  if (config.kind === 'end') {
    details.push(resultLabels[config.result]())
  }
  if (showPosition) {
    details.push(
      `${m.approval_flow_diff_position()} (${Math.round(position.x)}, ${Math.round(position.y)})`,
    )
  }
  return details.join(' · ')
}

function DiffRow({
  label,
  change,
  before,
  after,
}: {
  label: string
  change: string
  before?: string
  after?: string
}) {
  return (
    <li className="space-y-1.5 rounded-lg border px-3 py-2 text-sm wrap-break-word">
      <p className="font-medium">
        {change} · {label}
      </p>
      <dl className="space-y-1 text-xs">
        {before && (
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <dt className="text-muted-foreground">{m.approval_flow_diff_before()}</dt>
            <dd>{before}</dd>
          </div>
        )}
        {after && (
          <div className="grid grid-cols-[auto_1fr] gap-2">
            <dt className="text-muted-foreground">{m.approval_flow_diff_after()}</dt>
            <dd>{after}</dd>
          </div>
        )}
      </dl>
    </li>
  )
}

export function WorkflowImportDialog({
  workflow,
  capabilities,
  open,
  onOpenChange,
  onApply,
}: {
  workflow: Workflow
  capabilities?: WorkflowCapabilities
  open: boolean
  onOpenChange: (open: boolean) => void
  onApply: (draft: Workflow) => void
}) {
  const id = useId()
  const [state, setState] = useState<ImportState>({ status: 'empty' })
  const request = useRef(0)
  const draft = state.status === 'ready' ? state.draft : undefined
  const diff = draft && compareWorkflows(workflow, draft)
  const changed = Boolean(diff && (diff.steps.length || diff.transitions.length))
  const validation = draft && validateWorkflow(draft, capabilities)
  const live = Boolean(capabilities)
  const previousSteps = new Map(workflow.steps.map((step) => [step.id, step]))
  const nextSteps = new Map(draft?.steps.map((step) => [step.id, step]))

  function close(next: boolean) {
    if (!next) {
      request.current += 1
      setState({ status: 'empty' })
    }
    onOpenChange(next)
  }

  async function readFile(file: File | undefined) {
    const attempt = ++request.current
    if (!file) {
      setState({ status: 'empty' })
      return
    }
    if (file.size > MAX_FILE_BYTES) {
      setState({ status: 'tooLarge' })
      return
    }
    setState({ status: 'loading' })
    try {
      const parsed = readWorkflow(JSON.parse(await file.text()), live)
      if (request.current === attempt) {
        setState(parsed ? { status: 'ready', draft: parsed } : { status: 'invalid' })
      }
    } catch {
      if (request.current === attempt) {
        setState({ status: 'invalid' })
      }
    }
  }

  function targetLabel(edge: Transition | undefined, steps: Map<string, Step>) {
    const step = edge && steps.get(edge.target)
    return step ? stepTitle(step, live) : m.approval_flow_diff_disconnected()
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.approval_flow_workflow_import()}</DialogTitle>
          <DialogDescription>{m.approval_flow_import_description()}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-2">
          <Label htmlFor={id}>{m.approval_flow_import_file()}</Label>
          <Input
            id={id}
            type="file"
            accept=".json,application/json"
            onChange={(event) => void readFile(event.currentTarget.files?.item(0) ?? undefined)}
          />
          {state.status === 'loading' && (
            <p role="status" className="text-muted-foreground text-xs">
              {m.approval_flow_import_loading()}
            </p>
          )}
          {(state.status === 'invalid' || state.status === 'tooLarge') && (
            <p role="alert" className="text-destructive text-xs">
              {state.status === 'tooLarge'
                ? m.approval_flow_import_too_large()
                : m.approval_flow_import_read_error()}
            </p>
          )}
        </div>
        {diff &&
          (changed ? (
            <>
              {validation && !validation.valid && (
                <p className="text-warning text-xs">
                  {m.approval_flow_import_invalid_draft({ count: validation.issues.length })}
                </p>
              )}
              <ul className="max-h-[42dvh] space-y-2 overflow-y-auto">
                {diff.steps.map(({ key, before, after }) => {
                  const step = after ?? before
                  const moved = Boolean(
                    before &&
                    after &&
                    (before.position.x !== after.position.x ||
                      before.position.y !== after.position.y),
                  )
                  return (
                    step && (
                      <DiffRow
                        key={key}
                        label={stepTitle(step, live)}
                        change={changeLabel(before, after)}
                        before={before && stepSummary(before, moved, live)}
                        after={after && stepSummary(after, moved, live)}
                      />
                    )
                  )
                })}
                {diff.transitions.map(({ key, before, after }) => {
                  const edge = after ?? before
                  if (!edge) {
                    return null
                  }
                  const step = nextSteps.get(edge.source) ?? previousSteps.get(edge.source)
                  return (
                    step && (
                      <DiffRow
                        key={key}
                        change={changeLabel(before, after)}
                        label={m.approval_flow_diff_connection({
                          step: stepTitle(step, live),
                          branch: branchLabel(step, edge.outcome, live),
                        })}
                        before={targetLabel(before, previousSteps)}
                        after={targetLabel(after, nextSteps)}
                      />
                    )
                  )
                })}
              </ul>
            </>
          ) : (
            <p role="status" className="text-muted-foreground text-sm">
              {m.approval_flow_import_no_changes()}
            </p>
          ))}
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            {m.common_cancel()}
          </Button>
          <Button
            disabled={!draft || !changed}
            onClick={() => {
              if (draft && changed) {
                onApply(draft)
                close(false)
              }
            }}
          >
            {m.approval_flow_import_apply()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
