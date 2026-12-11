import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { ArrowRight, Check, FlaskConical, RotateCcw, X } from 'lucide-react'
import { useId, useState } from 'react'

import { amountOutcome, approvalReviewers, MAX_AMOUNT, type Workflow } from './workflow'
import {
  branchLabel,
  formatAmount,
  outcomeLabels,
  resultLabels,
  reviewerLabel,
  stepTitle,
} from './workflow-labels'
import {
  currentStep,
  MAX_SCENARIOS,
  repeatedApprovals,
  type ApprovalVote,
  type SavedScenario,
  type Simulation,
} from './workflow-run'

export function WorkflowSimulation({
  workflow,
  simulation,
  valid,
  onStart,
  onAdvance,
  onVote,
  onReset,
  onSaveScenario,
  scenarioCount,
}: {
  workflow: Workflow
  simulation: Simulation | undefined
  valid: boolean
  onStart: (amount: number) => void
  onAdvance: () => void
  onVote: (vote: ApprovalVote) => void
  onReset: () => void
  onSaveScenario: (scenario: SavedScenario) => boolean
  scenarioCount: number
}) {
  const id = useId()
  const [amount, setAmount] = useState('15000')
  const [name, setName] = useState('')
  const [reviewerId, setReviewerId] = useState('')
  const [saveStatus, setSaveStatus] = useState<'saved' | 'failed'>()
  const current = simulation && currentStep(workflow, simulation)

  if (!simulation || !current) {
    return (
      <form
        className="space-y-4 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (valid) {
            onStart(Number(amount))
          }
        }}
      >
        <p className="text-muted-foreground text-sm">{m.approval_flow_simulation_help()}</p>
        <div className="space-y-2">
          <Label htmlFor={id}>{m.approval_flow_test_amount()}</Label>
          <Input
            id={id}
            type="number"
            min={1}
            max={MAX_AMOUNT}
            required
            value={amount}
            onChange={(event) => setAmount(event.currentTarget.value)}
            className="tabular-nums"
          />
        </div>
        <Button type="submit" disabled={!valid} className="w-full">
          <FlaskConical />
          {m.approval_flow_run()}
        </Button>
        {!valid && <p className="text-destructive text-xs">{m.approval_flow_run_blocked()}</p>}
      </form>
    )
  }

  const { config } = current
  const branch =
    config.kind === 'condition' ? amountOutcome(simulation.amount, config.threshold) : undefined
  const votes = simulation.votes.filter(({ stepId }) => stepId === current.id)
  const remaining =
    config.kind === 'approval'
      ? approvalReviewers(config).filter(
          (reviewer) => !votes.some((vote) => vote.reviewer === reviewer),
        )
      : []
  const actingReviewer = remaining.includes(reviewerId) ? reviewerId : remaining.at(0)
  const repeats = repeatedApprovals(simulation)
  const atLimit = scenarioCount >= MAX_SCENARIOS

  return (
    <div className="space-y-4 p-4">
      <div className="bg-muted/30 rounded-lg border p-3" aria-live="polite">
        <p className="text-muted-foreground text-xs tabular-nums">
          {m.approval_flow_test_amount_value({ amount: formatAmount(simulation.amount) })}
        </p>
        <p className="mt-1 text-sm font-semibold">{stepTitle(current)}</p>
        {branch && (
          <p className="text-muted-foreground mt-1 text-xs">
            {m.approval_flow_matches_branch({ branch: branchLabel(current, branch) })}
          </p>
        )}
        {config.kind === 'approval' && (
          <p className="text-muted-foreground mt-1 text-xs tabular-nums">
            {m.approval_flow_quorum_progress({
              approved: votes.filter(({ decision }) => decision === 'approve').length,
              required: config.quorum,
            })}
          </p>
        )}
        {config.kind === 'end' && (
          <p
            className={cn(
              'mt-1 text-xs font-medium',
              config.result === 'rejected' ? 'text-destructive' : 'text-success',
            )}
          >
            {m.approval_flow_run_result({ result: resultLabels[config.result]() })}
          </p>
        )}
      </div>
      {actingReviewer && (
        <div
          className="space-y-2 rounded-lg border p-2"
          role="group"
          aria-label={reviewerLabel(actingReviewer)}
        >
          {remaining.length > 1 ? (
            <div className="space-y-2">
              <Label htmlFor={`${id}-acting`}>{m.approval_flow_simulate_as()}</Label>
              <Combobox
                id={`${id}-acting`}
                value={actingReviewer}
                searchable
                options={remaining.map((value) => ({ value, label: reviewerLabel(value) }))}
                onValueChange={setReviewerId}
              />
            </div>
          ) : (
            <p className="text-sm font-medium">{reviewerLabel(actingReviewer)}</p>
          )}
          <div className="flex gap-2">
            <Button
              className="flex-1"
              size="sm"
              onClick={() =>
                onVote({ stepId: current.id, reviewer: actingReviewer, decision: 'approve' })
              }
            >
              <Check />
              {outcomeLabels.approve()}
            </Button>
            <Button
              className="flex-1"
              size="sm"
              variant="destructive"
              onClick={() =>
                onVote({ stepId: current.id, reviewer: actingReviewer, decision: 'reject' })
              }
            >
              <X />
              {outcomeLabels.reject()}
            </Button>
          </div>
        </div>
      )}
      {(branch || config.kind === 'start') && (
        <Button className="w-full" onClick={onAdvance}>
          {m.approval_flow_continue()}
          <ArrowRight />
        </Button>
      )}
      {repeats.length > 0 && (
        <ul className="text-warning space-y-1 text-xs" aria-live="polite">
          {repeats.map(({ reviewer, stepId }) => (
            <li key={JSON.stringify([stepId, reviewer])}>
              {m.approval_flow_repeat_actual({ reviewer: reviewerLabel(reviewer) })}
            </li>
          ))}
        </ul>
      )}
      <section className="space-y-2 border-t pt-3" aria-labelledby={id}>
        <h3 id={id} className="text-sm font-medium">
          {m.approval_flow_path()}
        </h3>
        <ol className="space-y-2">
          {simulation.path.map((stepId, index) => {
            const step = workflow.steps.find((item) => item.id === stepId)
            return (
              step && (
                <li
                  className="flex items-start gap-2 text-sm"
                  key={stepId}
                  aria-current={step === current ? 'step' : undefined}
                >
                  <span className="bg-muted grid size-5 shrink-0 place-items-center rounded-full text-xs tabular-nums">
                    {index + 1}
                  </span>
                  <div className="min-w-0 wrap-break-word">
                    {stepTitle(step)}
                    {simulation.votes
                      .filter((vote) => vote.stepId === stepId)
                      .map(({ reviewer, decision }) => (
                        <p key={reviewer} className="text-muted-foreground text-xs">
                          {m.approval_flow_vote_cast({
                            reviewer: reviewerLabel(reviewer),
                            decision: outcomeLabels[decision](),
                          })}
                        </p>
                      ))}
                  </div>
                </li>
              )
            )
          })}
        </ol>
      </section>
      {config.kind === 'end' && (
        <form
          className="space-y-2 border-t pt-3"
          onSubmit={(event) => {
            event.preventDefault()
            const title = name.trim()
            if (title && !atLimit && saveStatus !== 'saved') {
              const saved = onSaveScenario({
                title,
                id: crypto.randomUUID(),
                amount: simulation.amount,
                votes: simulation.votes,
                path: simulation.path,
                result: config.result,
              })
              setSaveStatus(saved ? 'saved' : 'failed')
            }
          }}
        >
          <Label htmlFor={`${id}-scenario`}>{m.approval_flow_scenario_name()}</Label>
          <Input
            id={`${id}-scenario`}
            value={name}
            maxLength={60}
            disabled={atLimit || saveStatus === 'saved'}
            onChange={(event) => setName(event.currentTarget.value)}
            required
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={atLimit || !name.trim() || saveStatus === 'saved'}
          >
            {m.approval_flow_scenario_save()}
          </Button>
          {(saveStatus || atLimit) && (
            <p role="status" className="text-muted-foreground text-xs">
              {saveStatus === 'saved'
                ? m.approval_flow_scenario_saved()
                : atLimit
                  ? m.approval_flow_scenario_limit({ count: MAX_SCENARIOS })
                  : m.approval_flow_scenario_save_failed()}
            </p>
          )}
        </form>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setName('')
          setReviewerId('')
          setSaveStatus(undefined)
          onReset()
        }}
      >
        <RotateCcw />
        {m.approval_flow_exit_run()}
      </Button>
    </div>
  )
}
