import './workflow.css'

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { Tabs } from '@base-ui/react/tabs'
import { ReactFlowProvider, useReactFlow, type XYPosition } from '@xyflow/react'
import {
  AlertCircle,
  ArrowLeft,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  FlaskConical,
  GitBranch,
  Import,
  Download,
  LayoutGrid,
  Plus,
  Redo2,
  RotateCcw,
  ShieldCheck,
  Undo2,
} from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'

import { ApprovalFlowLayout } from './approval-flow-layout'
import { useWorkflowDraft } from './use-workflow-draft'
import { useWorkflowScenarios } from './use-workflow-scenarios'
import {
  connectionIssue,
  createApproval,
  exampleWorkflow,
  HIGH_VALUE_AMOUNT,
  MAX_STEPS,
  removeStep,
  setTransition,
  type Step,
  type StepConfig,
  type Transition,
  type Workflow,
  type WorkflowCapabilities,
  validateWorkflow,
} from './workflow'
import { WorkflowCanvas } from './workflow-canvas'
import { WorkflowInspector, WorkflowValidation } from './workflow-inspector'
import { kindLabels } from './workflow-labels'
import { arrangeWorkflow, NODE_HEIGHT, NODE_WIDTH } from './workflow-layout'
import {
  advanceSimulation,
  startSimulation,
  voteInSimulation,
  type ApprovalVote,
  type Simulation,
} from './workflow-run'
import { WorkflowScenarios } from './workflow-scenarios'
import { WorkflowSimulation } from './workflow-simulation'
import { downloadWorkflow, WorkflowImportDialog } from './workflow-transfer'

const stepOptions = [
  { config: createApproval('procurement'), icon: ShieldCheck },
  { config: { kind: 'condition', threshold: HIGH_VALUE_AMOUNT }, icon: GitBranch },
  { config: { kind: 'end', result: 'approved' }, icon: CheckCircle2 },
] satisfies { config: StepConfig; icon: typeof ShieldCheck }[]

const storageLabels = {
  example: m.approval_flow_example_loaded,
  saved: m.approval_flow_local_saved,
  loadFailed: m.approval_flow_load_failed,
  saveFailed: m.approval_flow_save_failed,
}

const panelLabels = {
  edit: m.approval_flow_properties,
  validation: m.approval_flow_validation,
  simulate: m.approval_flow_simulation,
  scenarios: m.approval_flow_scenarios,
}
type Panel = keyof typeof panelLabels

interface ServerDraft {
  readonly graph: Workflow
  readonly capabilities: WorkflowCapabilities
  readonly actions: (workflow: Workflow, valid: boolean) => ReactNode
}

function ApprovalFlowEditor({
  userId,
  draft,
  onBack,
}: {
  userId: string
  draft?: ServerDraft
  onBack?: () => void
}) {
  const { workflow, status, canUndo, canRedo, edit, undo, redo } = useWorkflowDraft(
    userId,
    draft?.graph,
  )
  const [selectedId, setSelectedId] = useState<string | undefined>(
    draft?.graph.steps.at(0)?.id ?? 'amount',
  )
  const [panel, setPanel] = useState<Panel>('edit')
  const [simulation, setSimulation] = useState<Simulation>()
  const [resetOpen, setResetOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const scenarioStore = useWorkflowScenarios(userId, !draft)
  const flow = useReactFlow()
  const panelRef = useRef<HTMLDivElement>(null)
  const selected = workflow.steps.find((step) => step.id === selectedId)
  const validation = validateWorkflow(workflow, draft?.capabilities)
  const nodeIssues = new Map<string, 'warning' | 'error'>()
  for (const warning of validation.warnings) {
    nodeIssues.set(warning.step.id, 'warning')
  }
  for (const issue of validation.issues) {
    nodeIssues.set(issue.step.id, 'error')
  }
  const storageError = status === 'loadFailed' || status === 'saveFailed'

  function revealPanel(value: Panel) {
    setPanel(value)
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: 'nearest' }))
  }

  function focusStep(id: string) {
    setSelectedId(id)
    setPanel('edit')
    void flow.fitView({ nodes: [{ id }], maxZoom: 1, padding: '12%' })
  }

  function addStep(requested: StepConfig) {
    const field = draft?.capabilities.fields.at(0)
    const config: StepConfig =
      draft && requested.kind === 'approval'
        ? createApproval('')
        : draft && requested.kind === 'condition'
          ? { ...requested, threshold: 0, field }
          : requested
    const id = crypto.randomUUID()
    const anchor = (selected ?? workflow.steps.at(0))?.position ?? { x: 0, y: 0 }
    const position = { x: anchor.x + 30, y: anchor.y + 140 }
    while (
      workflow.steps.some(
        ({ position: other }) =>
          Math.abs(other.x - position.x) < 230 && Math.abs(other.y - position.y) < 112,
      )
    ) {
      position.y += 140
    }
    edit((current) =>
      current.steps.length < MAX_STEPS
        ? { ...current, steps: [...current.steps, { id, title: '', config, position }] }
        : current,
    )
    setSelectedId(id)
    setPanel('edit')
    void flow.setCenter(position.x + NODE_WIDTH / 2, position.y + NODE_HEIGHT / 2, { zoom: 1 })
  }

  function editStep(step: Step) {
    edit((current) => {
      const steps = current.steps.map((previous) =>
        previous.id === step.id &&
        (previous.title !== step.title ||
          JSON.stringify(previous.config) !== JSON.stringify(step.config))
          ? { ...previous, title: step.title, config: step.config }
          : previous,
      )
      return steps.some((item, index) => item !== current.steps[index])
        ? { ...current, steps }
        : current
    })
  }

  function moveSteps(positions: Map<string, XYPosition>) {
    edit((current) => {
      const steps = current.steps.map((step) => {
        const position = positions.get(step.id)
        return position && (position.x !== step.position.x || position.y !== step.position.y)
          ? { ...step, position }
          : step
      })
      return steps.some((step, index) => step !== current.steps[index])
        ? { ...current, steps }
        : current
    })
  }

  function connect(transition: Transition) {
    // 画布连线只能接空端口，避免拖动时无意覆盖现有分支。
    edit((current) =>
      connectionIssue(current, transition) ? current : setTransition(current, transition),
    )
  }

  function fitAfterEdit() {
    requestAnimationFrame(() => void flow.fitView({ padding: '10%', maxZoom: 1.05 }))
  }

  function arrange() {
    moveSteps(arrangeWorkflow(workflow))
    fitAfterEdit()
  }

  function applyImport(draft: Workflow) {
    edit(() => draft)
    setSelectedId(undefined)
    fitAfterEdit()
  }

  function start(amount: number) {
    if (validation.valid) {
      setSimulation(startSimulation(workflow, amount))
    }
  }

  function advance() {
    const expectedStep = simulation?.path.at(-1)
    setSimulation((run) =>
      run && run.path.at(-1) === expectedStep ? advanceSimulation(workflow, run) : run,
    )
  }

  function vote(ballot: ApprovalVote) {
    setSimulation((run) => (run ? voteInSimulation(workflow, run, ballot) : run))
  }

  return (
    <>
      <ApprovalFlowLayout
        draft={Boolean(draft)}
        actions={
          draft ? (
            draft.actions(workflow, validation.valid)
          ) : (
            <div className="flex flex-wrap gap-2">
              {onBack && (
                <Button variant="ghost" onClick={onBack}>
                  <ArrowLeft />
                  {m.approvals_workflow_back()}
                </Button>
              )}
              <Button size="lg" onClick={() => revealPanel('simulate')}>
                <FlaskConical />
                {m.approval_flow_simulation()}
              </Button>
            </div>
          )
        }
        toolbar={
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <DropdownMenu>
                <DropdownMenuTrigger
                  disabled={Boolean(simulation) || workflow.steps.length >= MAX_STEPS}
                  render={<Button variant="outline" />}
                >
                  <Plus />
                  {m.approval_flow_add_step()}
                  <ChevronDown className="text-muted-foreground size-3" />
                </DropdownMenuTrigger>
                <DropdownMenuContent className="min-w-36">
                  {stepOptions.map(({ config, icon: Icon }) => (
                    <DropdownMenuItem
                      key={config.kind}
                      disabled={Boolean(
                        draft &&
                        config.kind === 'condition' &&
                        draft.capabilities.fields.length === 0,
                      )}
                      onClick={() => addStep(config)}
                    >
                      <Icon />
                      {kindLabels[config.kind]()}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="icon"
                aria-label={m.approval_flow_undo()}
                title={m.approval_flow_undo()}
                disabled={!canUndo || Boolean(simulation)}
                onClick={undo}
              >
                <Undo2 />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={m.approval_flow_redo()}
                title={m.approval_flow_redo()}
                disabled={!canRedo || Boolean(simulation)}
                onClick={redo}
              >
                <Redo2 />
              </Button>
              {!draft && (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={Boolean(simulation)}
                  aria-label={m.approval_flow_reset()}
                  title={m.approval_flow_reset()}
                  onClick={() => setResetOpen(true)}
                >
                  <RotateCcw />
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                disabled={Boolean(simulation)}
                aria-label={m.approval_flow_arrange()}
                title={m.approval_flow_arrange()}
                onClick={arrange}
              >
                <LayoutGrid />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                disabled={Boolean(simulation)}
                aria-label={m.approval_flow_workflow_import()}
                title={m.approval_flow_workflow_import()}
                onClick={() => setImportOpen(true)}
              >
                <Import />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label={m.approval_flow_workflow_export()}
                title={m.approval_flow_workflow_export()}
                onClick={() => downloadWorkflow(workflow)}
              >
                <Download />
              </Button>
              <AlertDialog open={resetOpen} onOpenChange={setResetOpen}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>{m.approval_flow_reset()}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {m.approval_flow_reset_description()}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{m.common_cancel()}</AlertDialogCancel>
                    <Button
                      onClick={() => {
                        edit(() =>
                          status === 'loadFailed' ? { ...exampleWorkflow } : exampleWorkflow,
                        )
                        setSelectedId('amount')
                        setPanel('edit')
                        setResetOpen(false)
                        fitAfterEdit()
                      }}
                    >
                      {m.approval_flow_reset()}
                    </Button>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
            <Button variant="ghost" size="sm" onClick={() => revealPanel('validation')}>
              {!validation.valid ? (
                <>
                  <AlertCircle className="text-destructive" />
                  {m.approval_flow_issue_count({ count: validation.issues.length })}
                </>
              ) : validation.warnings.length ? (
                <>
                  <AlertTriangle className="text-warning" />
                  {m.approval_flow_warning_count({ count: validation.warnings.length })}
                </>
              ) : (
                <>
                  <CheckCircle2 className="text-success" />
                  {m.approval_flow_validation_pass()}
                </>
              )}
            </Button>
          </>
        }
        canvas={
          <WorkflowCanvas
            workflow={workflow}
            live={Boolean(draft)}
            selectedId={selected?.id}
            simulation={simulation}
            nodeIssues={nodeIssues}
            onSelect={setSelectedId}
            onMove={moveSteps}
            onConnect={connect}
          />
        }
        inspector={
          <Tabs.Root
            ref={panelRef}
            value={panel}
            onValueChange={setPanel}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <Tabs.List
              aria-label={m.approval_flow_editor_panel()}
              className="flex min-h-13 shrink-0 items-stretch gap-1 border-b px-3"
            >
              {(draft
                ? (['edit', 'validation'] as const)
                : (Object.keys(panelLabels) as Panel[])
              ).map((value) => (
                <Tabs.Tab
                  value={value}
                  key={value}
                  className="text-muted-foreground hover:text-foreground data-active:border-primary data-active:text-foreground flex-1 border-b-2 border-transparent px-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset"
                >
                  {panelLabels[value]()}
                </Tabs.Tab>
              ))}
            </Tabs.List>
            <Tabs.Panel
              value="edit"
              className="min-w-0 @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1 @[61rem]/approval:overflow-auto"
            >
              {simulation ? (
                <p className="text-muted-foreground p-4 text-sm">
                  {m.approval_flow_simulation_locked()}
                </p>
              ) : (
                <WorkflowInspector
                  workflow={workflow}
                  step={selected}
                  live={draft?.capabilities}
                  onFocus={focusStep}
                  onEdit={editStep}
                  onConnect={(transition) => edit((current) => setTransition(current, transition))}
                  onRemove={(id) => {
                    edit((current) => removeStep(current, id))
                    setSelectedId(undefined)
                  }}
                />
              )}
            </Tabs.Panel>
            <Tabs.Panel
              value="validation"
              className="min-w-0 @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1 @[61rem]/approval:overflow-auto"
            >
              <WorkflowValidation
                validation={validation}
                live={Boolean(draft)}
                onFocus={focusStep}
              />
            </Tabs.Panel>
            {!draft && (
              <>
                <Tabs.Panel
                  value="simulate"
                  keepMounted
                  className="min-w-0 @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1 @[61rem]/approval:overflow-auto"
                >
                  <WorkflowSimulation
                    workflow={workflow}
                    simulation={simulation}
                    valid={validation.valid}
                    onStart={start}
                    onAdvance={advance}
                    onVote={vote}
                    onSaveScenario={scenarioStore.save}
                    scenarioCount={scenarioStore.scenarios.length}
                    onReset={() => setSimulation(undefined)}
                  />
                </Tabs.Panel>
                <Tabs.Panel
                  value="scenarios"
                  keepMounted
                  className="min-w-0 @[61rem]/approval:min-h-0 @[61rem]/approval:flex-1 @[61rem]/approval:overflow-auto"
                >
                  <WorkflowScenarios
                    workflow={workflow}
                    valid={validation.valid}
                    saved={scenarioStore.scenarios}
                    storageStatus={scenarioStore.status}
                    onRemove={scenarioStore.remove}
                  />
                </Tabs.Panel>
              </>
            )}
          </Tabs.Root>
        }
        status={
          <>
            <span className="tabular-nums">
              {m.approval_flow_graph_count({
                steps: workflow.steps.length,
                edges: workflow.transitions.length,
              })}
            </span>
            {!draft && (
              <>
                <span aria-hidden="true" className="bg-border size-1 rounded-full" />
                <span role="status" className={cn(storageError && 'text-destructive')}>
                  {storageLabels[status]()}
                </span>
              </>
            )}
          </>
        }
      />
      <WorkflowImportDialog
        workflow={workflow}
        capabilities={draft?.capabilities}
        open={importOpen}
        onOpenChange={setImportOpen}
        onApply={applyImport}
      />
    </>
  )
}

export function ApprovalFlowPage({ draft, onBack }: { draft?: ServerDraft; onBack?: () => void }) {
  const userId = useAuthStore((state) => state.auth.user?.id)
  if (!userId) {
    return null
  }
  return (
    <ReactFlowProvider key={userId}>
      <ApprovalFlowEditor userId={userId} draft={draft} onBack={onBack} />
    </ReactFlowProvider>
  )
}
