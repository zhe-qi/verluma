import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { DirectoryPicker } from '@/features/approvals/directory-picker'
import { m } from '@/paraglide/messages.js'
import { AlertCircle, AlertTriangle, ArrowUpRight, Check, GitBranch, Trash2 } from 'lucide-react'
import { useId, useState, type KeyboardEvent } from 'react'

import {
  approvalAssignmentIssue,
  approvalReviewers,
  connectionIssue,
  MAX_AMOUNT,
  outputsFor,
  results,
  type StepConfig,
  type ApprovalConfig,
  type Step,
  type Transition,
  type Workflow,
  type WorkflowCapabilities,
  type validateWorkflow,
} from './workflow'
import { directoryRoles } from './workflow-directory'
import {
  assignmentIssueLabels,
  branchLabel,
  departmentLabels,
  formatAmount,
  kindLabels,
  resultLabels,
  reviewerLabel,
  roleLabel,
  stepTitle,
} from './workflow-labels'
import { WorkflowReviewerPicker } from './workflow-reviewer-picker'

const selectStyle =
  'h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50'

function commitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    event.currentTarget.blur()
  }
}

function StepNumber({
  label,
  value,
  min,
  max,
  integer = true,
  optional = false,
  disabled = false,
  placeholder,
  onCommit,
}: {
  label: string
  value: number | undefined
  min?: number
  max?: number
  integer?: boolean
  optional?: boolean
  disabled?: boolean
  placeholder?: string
  onCommit: (value: number | undefined) => void
}) {
  const id = useId()
  const [invalid, setInvalid] = useState(false)
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        step={integer ? 1 : 'any'}
        required={!optional}
        disabled={disabled}
        defaultValue={value}
        placeholder={placeholder}
        className="tabular-nums"
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        onChange={() => setInvalid(false)}
        onKeyDown={commitOnEnter}
        onBlur={({ currentTarget }) => {
          if (!currentTarget.validity.valid) {
            currentTarget.value = value === undefined ? '' : String(value)
            setInvalid(true)
            return
          }
          setInvalid(false)
          onCommit(currentTarget.value === '' ? undefined : currentTarget.valueAsNumber)
        }}
      />
      {invalid && (
        <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
          {m.approval_flow_number_invalid()}
        </p>
      )}
    </div>
  )
}

function StepProperties({
  step,
  live,
  onEdit,
}: {
  step: Step
  live?: WorkflowCapabilities
  onEdit: (step: Step) => void
}) {
  const id = useId()
  const { config } = step
  const [selectPeopleFor, setSelectPeopleFor] = useState<ApprovalConfig['assignment']>()
  const [assignmentError, setAssignmentError] = useState('')
  const role = config.kind === 'approval' ? config.role : ''
  const currentAssignment = config.kind === 'approval' ? config.assignment : undefined
  const pendingPeople = selectPeopleFor !== undefined && selectPeopleFor === currentAssignment
  const mode = pendingPeople ? 'people' : currentAssignment?.kind
  const reviewers = currentAssignment?.kind === 'people' ? currentAssignment.ids : []
  const assignmentModes =
    live && (live.organizationLeader || mode === 'organizationLeader')
      ? (['role', 'people', 'organizationLeader'] as const)
      : (['role', 'people'] as const)
  const assignmentLabels = {
    role: m.approval_flow_by_role,
    people: m.approval_flow_by_people,
    organizationLeader: m.approvals_workflow_leader,
  }
  const roleOptions = directoryRoles.map(({ id, department }) => ({
    value: id,
    label: roleLabel(id),
    description: departmentLabels[department](),
  }))

  function editConfig(next: StepConfig) {
    onEdit({ ...step, config: next })
  }

  function changeMode(assignment: ApprovalConfig['assignment']['kind']) {
    if (config.kind !== 'approval') {
      return
    }
    setAssignmentError('')
    if (assignment === 'people') {
      setSelectPeopleFor(config.assignment)
      return
    }
    setSelectPeopleFor(undefined)
    editConfig({
      ...config,
      role: live && assignment === 'organizationLeader' ? '' : config.role,
      assignment: { kind: assignment },
      quorum: assignment === 'organizationLeader' ? 1 : config.quorum,
    })
  }

  function changeReviewers(ids: string[]) {
    if (config.kind !== 'approval') {
      return
    }
    const next: ApprovalConfig = {
      ...config,
      role: live ? '' : config.role,
      assignment: { kind: 'people', ids },
    }
    const issue = approvalAssignmentIssue(next, live)
    if (issue) {
      setAssignmentError(assignmentIssueLabels[issue]())
      return
    }
    setSelectPeopleFor(undefined)
    setAssignmentError('')
    editConfig(next)
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor={`${id}-title`}>{m.approval_flow_step_name()}</Label>
        <Input
          key={step.title}
          id={`${id}-title`}
          maxLength={60}
          defaultValue={step.title}
          placeholder={stepTitle({ ...step, title: '' }, Boolean(live))}
          onKeyDown={commitOnEnter}
          onBlur={({ currentTarget }) => {
            const title = currentTarget.value.trim()
            currentTarget.value = title
            onEdit({ ...step, title })
          }}
        />
      </div>
      {config.kind === 'condition' && (
        <>
          {live && (
            <div className="space-y-2">
              <Label htmlFor={`${id}-field`}>{m.approvals_workflow_field()}</Label>
              <select
                id={`${id}-field`}
                className={selectStyle}
                value={
                  live.fields.includes(config.field ?? 'amount') ? (config.field ?? 'amount') : ''
                }
                onChange={({ currentTarget }) =>
                  editConfig({ ...config, field: currentTarget.value })
                }
              >
                <option value="" disabled>
                  {m.approvals_workflow_field_invalid()}
                </option>
                {live.fields.map((field) => (
                  <option key={field} value={field}>
                    {field}
                  </option>
                ))}
              </select>
            </div>
          )}
          <StepNumber
            key={config.threshold}
            label={live ? m.approvals_workflow_threshold() : m.approval_flow_threshold()}
            value={config.threshold}
            min={live ? undefined : 1}
            max={live ? undefined : MAX_AMOUNT}
            integer={!live}
            onCommit={(threshold) => {
              if (threshold !== undefined) {
                editConfig({ ...config, threshold })
              }
            }}
          />
        </>
      )}
      {config.kind === 'approval' && (
        <>
          {!live && (
            <div className="space-y-2">
              <Label htmlFor={`${id}-role`}>{m.approval_flow_role()}</Label>
              <Combobox
                id={`${id}-role`}
                value={role}
                options={roleOptions}
                searchable
                fallbackLabel={roleLabel(role)}
                placeholder={m.approval_flow_role_search()}
                onValueChange={(value) => editConfig({ ...config, role: value })}
              />
            </div>
          )}
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">{m.approval_flow_assignment()}</legend>
            <div className="grid grid-cols-2 gap-2">
              {assignmentModes.map((kind) => (
                <label
                  key={kind}
                  className="flex items-center gap-2 rounded-lg border px-2 py-1.5 text-xs has-[:disabled]:opacity-60"
                >
                  <input
                    type="radio"
                    name={`${id}-assignment`}
                    checked={mode === kind}
                    disabled={kind === 'organizationLeader' && !live?.organizationLeader}
                    className="accent-primary"
                    onChange={() => changeMode(kind)}
                  />
                  {assignmentLabels[kind]()}
                </label>
              ))}
            </div>
            {mode === 'organizationLeader' ? (
              <p className="text-muted-foreground text-xs">
                {live?.organizationLeader
                  ? m.approvals_workflow_leader_help()
                  : m.approvals_workflow_leader_invalid()}
              </p>
            ) : live ? (
              mode === 'role' ? (
                <DirectoryPicker
                  key="role"
                  kind="role"
                  value={role}
                  onChange={(value) => editConfig({ ...config, role: value })}
                />
              ) : (
                <DirectoryPicker
                  key="people"
                  kind="people"
                  value={reviewers}
                  onChange={changeReviewers}
                />
              )
            ) : mode === 'people' ? (
              <WorkflowReviewerPicker value={reviewers} onChange={changeReviewers} />
            ) : (
              <p className="text-muted-foreground text-xs">
                {m.approval_flow_role_members({ count: approvalReviewers(config).length })}
              </p>
            )}
            {assignmentError ? (
              <p role="alert" className="text-destructive text-xs">
                {assignmentError}
              </p>
            ) : (
              pendingPeople && (
                <p className="text-muted-foreground text-xs">
                  {m.approval_flow_assignment_pending()}
                </p>
              )
            )}
          </fieldset>
          <StepNumber
            key={`quorum-${config.quorum}-${mode === 'organizationLeader'}`}
            label={m.approval_flow_quorum()}
            value={mode === 'organizationLeader' ? 1 : config.quorum}
            min={1}
            max={config.assignment.kind === 'people' ? config.assignment.ids.length : 250}
            disabled={config.assignment.kind === 'organizationLeader'}
            onCommit={(quorum) => {
              if (quorum !== undefined) {
                setAssignmentError('')
                editConfig({ ...config, quorum })
              }
            }}
          />
          {live && (
            <StepNumber
              key={`timeout-${config.timeoutMinutes}`}
              label={m.approvals_workflow_timeout()}
              value={config.timeoutMinutes}
              min={1}
              max={43200}
              optional
              placeholder="1440"
              onCommit={(timeoutMinutes) => editConfig({ ...config, timeoutMinutes })}
            />
          )}
        </>
      )}
      {config.kind === 'end' && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-result`}>{m.approval_flow_result()}</Label>
          <select
            id={`${id}-result`}
            value={config.result}
            className={selectStyle}
            onChange={({ currentTarget }) => {
              const result = results.find((item) => item === currentTarget.value)
              if (result) {
                editConfig({ ...config, result })
              }
            }}
          >
            {results.map((result) => (
              <option key={result} value={result}>
                {resultLabels[result]()}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  )
}

interface InspectorProps {
  workflow: Workflow
  step: Step | undefined
  live?: WorkflowCapabilities
  onFocus: (id: string) => void
  onEdit: (step: Step) => void
  onConnect: (transition: Transition) => void
  onRemove: (id: string) => void
}

export function WorkflowInspector({
  workflow,
  step,
  live,
  onFocus,
  onEdit,
  onConnect,
  onRemove,
}: InspectorProps) {
  const id = useId()
  return (
    <div className="space-y-5 p-4">
      <div className="space-y-2">
        <Label htmlFor={id}>{m.approval_flow_selected_step()}</Label>
        <select
          id={id}
          className={selectStyle}
          value={step?.id ?? ''}
          onChange={(event) => onFocus(event.currentTarget.value)}
        >
          <option value="" disabled>
            {m.approval_flow_select_step()}
          </option>
          {workflow.steps.map((item) => (
            <option key={item.id} value={item.id}>
              {stepTitle(item, Boolean(live))}
            </option>
          ))}
        </select>
      </div>
      {step ? (
        <>
          <div className="space-y-3 border-t pt-4">
            <p className="text-muted-foreground text-xs font-medium">
              {kindLabels[step.config.kind]()}
            </p>
            <StepProperties key={step.id} step={step} live={live} onEdit={onEdit} />
          </div>
          {outputsFor(step).length > 0 && (
            <section className="space-y-3 border-t pt-4" aria-labelledby={`${id}-branches`}>
              <h3 id={`${id}-branches`} className="flex items-center gap-2 text-sm font-medium">
                <GitBranch className="text-muted-foreground size-4" />
                {m.approval_flow_branch_destinations()}
              </h3>
              {outputsFor(step).map((outcome) => {
                const current = workflow.transitions.find(
                  (edge) => edge.source === step.id && edge.outcome === outcome,
                )
                const unconnected = current
                  ? {
                      ...workflow,
                      transitions: workflow.transitions.filter((edge) => edge !== current),
                    }
                  : workflow
                return (
                  <div className="space-y-2" key={outcome}>
                    <Label htmlFor={`${id}-${outcome}`}>
                      {branchLabel(step, outcome, Boolean(live))}
                    </Label>
                    <select
                      id={`${id}-${outcome}`}
                      className={selectStyle}
                      value={current?.target ?? ''}
                      onChange={(event) =>
                        onConnect({ source: step.id, outcome, target: event.currentTarget.value })
                      }
                    >
                      <option value="">{m.approval_flow_unconnected()}</option>
                      {workflow.steps
                        .filter(
                          (target) =>
                            !connectionIssue(unconnected, {
                              source: step.id,
                              outcome,
                              target: target.id,
                            }),
                        )
                        .map((target) => (
                          <option value={target.id} key={target.id}>
                            {stepTitle(target, Boolean(live))}
                          </option>
                        ))}
                    </select>
                  </div>
                )
              })}
            </section>
          )}
          {step.config.kind !== 'start' && (
            <div className="border-t pt-4">
              <Button variant="destructive" size="sm" onClick={() => onRemove(step.id)}>
                <Trash2 />
                {m.approval_flow_delete_step()}
              </Button>
            </div>
          )}
        </>
      ) : (
        <p className="text-muted-foreground text-sm">{m.approval_flow_inspector_empty()}</p>
      )}
    </div>
  )
}

export function WorkflowValidation({
  validation,
  live = false,
  onFocus,
}: {
  validation: ReturnType<typeof validateWorkflow>
  live?: boolean
  onFocus: (id: string) => void
}) {
  const entries = [
    ...validation.issues.map((issue) => {
      const description =
        issue.code === 'missingOutput'
          ? m.approval_flow_missing_output({ name: branchLabel(issue.step, issue.outcome, live) })
          : issue.code === 'unreachable'
            ? m.approval_flow_unreachable()
            : issue.code === 'invalidAssignment'
              ? assignmentIssueLabels[issue.reason]()
              : issue.code === 'invalidField'
                ? m.approvals_workflow_field_invalid()
                : issue.code === 'missingHumanApproval'
                  ? m.approvals_workflow_no_human_approval()
                  : m.approval_flow_no_approved_path()
      return {
        key: JSON.stringify([
          issue.step.id,
          issue.code,
          issue.code === 'missingOutput' && issue.outcome,
        ]),
        severity: 'error',
        step: issue.step,
        description,
      }
    }),
    ...validation.warnings.map((warning) => {
      let description: string
      let detail: string | undefined
      switch (warning.code) {
        case 'repeatRole':
          description = m.approval_flow_repeat_role({ role: roleLabel(warning.role) })
          break
        case 'repeatReviewer':
          detail = warning.reviewer
          description = m.approval_flow_repeat_reviewer({
            reviewer: reviewerLabel(warning.reviewer),
          })
          break
        case 'unreachableBranch':
          detail = warning.outcome
          description = m.approval_flow_unreachable_branch({
            name: branchLabel(warning.step, warning.outcome),
          })
          break
        case 'highValueReview':
          description = m.approval_flow_high_value_review({ amount: formatAmount(warning.amount) })
          break
      }
      return {
        key: JSON.stringify([warning.step.id, warning.code, detail]),
        severity: 'warning',
        step: warning.step,
        description,
      }
    }),
  ]
  return (
    <div className="space-y-4 p-4">
      {validation.valid ? (
        <p className="flex items-start gap-2 text-sm">
          <Check className="text-success mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {entries.length
            ? m.approval_flow_validation_warnings_help()
            : m.approval_flow_validation_ready()}
        </p>
      ) : (
        <p className="text-muted-foreground text-sm">{m.approval_flow_validation_help()}</p>
      )}
      {entries.length > 0 && (
        <ul className="space-y-2">
          {entries.map(({ key, step, description, severity }) => (
            <li key={key}>
              <button
                type="button"
                className="hover:bg-muted flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-start text-sm"
                onClick={() => onFocus(step.id)}
              >
                {severity === 'warning' ? (
                  <AlertTriangle
                    className="text-warning mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <AlertCircle
                    className="text-destructive mt-0.5 size-4 shrink-0"
                    aria-hidden="true"
                  />
                )}
                <span className="min-w-0 flex-1 wrap-break-word">
                  <span className="block font-medium">{stepTitle(step, live)}</span>
                  <span className="text-muted-foreground block text-xs">{description}</span>
                </span>
                <ArrowUpRight
                  className="text-muted-foreground mt-0.5 size-4 shrink-0"
                  aria-hidden="true"
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
