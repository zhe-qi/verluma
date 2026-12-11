import { BaseHandle } from '@/components/base-handle'
import {
  BaseNode,
  BaseNodeContent,
  BaseNodeHeader,
  BaseNodeHeaderTitle,
} from '@/components/base-node'
import { Button } from '@/components/ui/button'
import { useTheme } from '@/context/theme-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import {
  Background,
  MarkerType,
  MiniMap,
  Panel,
  Position,
  ReactFlow,
  useReactFlow,
  type BuiltInEdge,
  type Connection,
  type Edge,
  type Node,
  type OnNodesChange,
  type NodeProps,
  type XYPosition,
} from '@xyflow/react'
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Maximize,
  Minus,
  Plus,
  Send,
  ShieldCheck,
  XCircle,
} from 'lucide-react'
import { useState } from 'react'

import {
  approvalReviewers,
  connectionIssue,
  outcomes,
  outputsFor,
  transitionId,
  type Step,
  type Transition,
  type Workflow,
} from './workflow'
import { branchLabel, formatAmount, kindLabels, roleLabel, stepTitle } from './workflow-labels'
import { NODE_HEIGHT, NODE_WIDTH } from './workflow-layout'
import type { Simulation } from './workflow-run'

const INPUT_HANDLE = 'incoming'
const fitViewOptions = { padding: '7%', maxZoom: 1.05 } as const
const edgeLabelPadding: [number, number] = [7, 4]
const portClass =
  'pointer-coarse:size-[18px] [&.connectable:is(:hover,.connectingfrom,.valid)]:border-primary [&.connectable:is(:hover,.connectingfrom,.valid)]:bg-primary'

type IssueSeverity = 'error' | 'warning'
type CanvasNode = Node<
  { step: Step; live: boolean; phase?: 'current' | 'visited'; issue?: IssueSeverity },
  'approval'
>

const nodeIcons = { start: Send, approval: ShieldCheck, condition: GitBranch, end: CheckCircle2 }

function ApprovalNode({ data: { step, phase, issue, live } }: NodeProps<CanvasNode>) {
  const { config } = step
  const rejected = config.kind === 'end' && config.result === 'rejected'
  const Icon = rejected ? XCircle : nodeIcons[config.kind]
  const tone = rejected
    ? 'text-destructive bg-destructive/10'
    : {
        start: 'bg-primary/10 text-primary',
        approval: 'bg-primary/10 text-primary',
        condition: 'bg-warning/15 text-foreground',
        end: 'bg-success/15 text-foreground',
      }[config.kind]
  const outputs = outputsFor(step)
  const reviewerCount = config.kind === 'approval' ? approvalReviewers(config).length : 0

  return (
    <BaseNode
      data-step-id={step.id}
      className={cn(
        'h-full w-full rounded-xl shadow-xs',
        phase === 'current' && 'border-primary ring-2 ring-primary/40',
        phase === 'visited' && 'border-primary/60',
        issue === 'warning' && 'ring-1 ring-warning',
        issue === 'error' && 'ring-1 ring-destructive',
      )}
    >
      {config.kind !== 'start' && (
        <BaseHandle
          id={INPUT_HANDLE}
          type="target"
          position={config.kind === 'end' ? Position.Top : Position.Left}
          className={portClass}
          aria-label={m.approval_flow_incoming()}
        />
      )}
      {outputs.map((outcome, index) => {
        const down = index === 1
        return (
          <BaseHandle
            key={outcome}
            id={outcome}
            type="source"
            position={down ? Position.Bottom : Position.Right}
            style={down ? { left: '65%' } : undefined}
            className={portClass}
            aria-label={branchLabel(step, outcome, live)}
          />
        )
      })}
      <BaseNodeHeader className="m-0 justify-start gap-2.5 pt-3">
        <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', tone)}>
          <Icon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="text-muted-foreground text-[11px] leading-none">
            {kindLabels[config.kind]()}
          </p>
          <BaseNodeHeaderTitle className="mt-1 truncate text-sm leading-tight">
            {stepTitle(step, live)}
          </BaseNodeHeaderTitle>
        </div>
        {issue === 'error' && (
          <AlertCircle className="text-destructive size-4 shrink-0" aria-hidden="true" />
        )}
        {issue === 'warning' && (
          <AlertTriangle className="text-warning size-4 shrink-0" aria-hidden="true" />
        )}
      </BaseNodeHeader>
      <BaseNodeContent className="text-muted-foreground py-0 ps-[3.25rem] pe-2 text-xs leading-tight tabular-nums">
        {phase === 'current'
          ? m.approval_flow_current_step()
          : config.kind === 'condition'
            ? live
              ? `${config.field ?? 'amount'} ≥ ${config.threshold}`
              : m.approval_flow_threshold_summary({ amount: formatAmount(config.threshold) })
            : config.kind === 'approval'
              ? live
                ? config.assignment.kind === 'organizationLeader'
                  ? m.approvals_workflow_leader()
                  : m.approvals_node_quorum({ count: config.quorum })
                : reviewerCount > 1
                  ? m.approval_flow_quorum_rule({
                      count: reviewerCount,
                      required: config.quorum,
                    })
                  : m.approval_flow_assigned_role({ role: roleLabel(config.role) })
              : null}
      </BaseNodeContent>
    </BaseNode>
  )
}

const nodeTypes = { approval: ApprovalNode }

function toTransition(connection: Connection | Edge): Transition | undefined {
  const outcome = outcomes.find((port) => port === connection.sourceHandle)
  if (outcome && connection.targetHandle === INPUT_HANDLE) {
    return { source: connection.source, outcome, target: connection.target }
  }
}

function CanvasControls() {
  const flow = useReactFlow<CanvasNode>()
  return (
    <Panel
      position="bottom-left"
      className="bg-card flex items-center rounded-lg border p-0.5 shadow-xs"
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={m.approval_flow_zoom_out()}
        title={m.approval_flow_zoom_out()}
        onClick={() => void flow.zoomOut()}
      >
        <Minus />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={m.approval_flow_zoom_in()}
        title={m.approval_flow_zoom_in()}
        onClick={() => void flow.zoomIn()}
      >
        <Plus />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={m.approval_flow_fit()}
        title={m.approval_flow_fit()}
        onClick={() => void flow.fitView(fitViewOptions)}
      >
        <Maximize />
      </Button>
    </Panel>
  )
}

interface WorkflowCanvasProps {
  workflow: Workflow
  live?: boolean
  selectedId: string | undefined
  simulation: Simulation | undefined
  nodeIssues: ReadonlyMap<string, IssueSeverity>
  onSelect: (id: string | undefined) => void
  onMove: (positions: Map<string, XYPosition>) => void
  onConnect: (connection: Transition) => void
}

export function WorkflowCanvas({
  workflow,
  live = false,
  selectedId,
  simulation,
  nodeIssues,
  onSelect,
  onMove,
  onConnect,
}: WorkflowCanvasProps) {
  const { resolvedTheme } = useTheme()
  const [dragPositions, setDragPositions] = useState(() => new Map<string, XYPosition>())
  const [measurements, setMeasurements] = useState<ReadonlyMap<string, CanvasNode['measured']>>(
    () => new Map(),
  )
  const steps = new Map(workflow.steps.map((step) => [step.id, step]))
  const nodes = workflow.steps.map((step): CanvasNode => ({
    id: step.id,
    type: 'approval',
    position: dragPositions.get(step.id) ?? step.position,
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
    measured: measurements.get(step.id),
    selected: step.id === selectedId,
    draggable: !simulation,
    ariaLabel:
      nodeIssues.get(step.id) === 'error'
        ? m.approval_flow_node_issue({ name: stepTitle(step, live) })
        : nodeIssues.get(step.id) === 'warning'
          ? m.approval_flow_node_warning({ name: stepTitle(step, live) })
          : stepTitle(step, live),
    data: {
      step,
      live,
      issue: nodeIssues.get(step.id),
      phase:
        simulation?.path.at(-1) === step.id
          ? 'current'
          : simulation?.path.includes(step.id)
            ? 'visited'
            : undefined,
    },
  }))
  const incomingByStep = Map.groupBy(workflow.transitions, ({ target }) => target)
  const edges = workflow.transitions.map((transition): BuiltInEdge => {
    const { source, target, outcome } = transition
    const id = transitionId(transition)
    const step = steps.get(source)
    const incoming = incomingByStep.get(target) ?? []
    const visited = simulation?.edges.includes(id)
    const color = visited
      ? 'var(--primary)'
      : outcome === 'reject'
        ? 'var(--destructive)'
        : 'var(--muted-foreground)'
    return {
      id,
      source,
      target,
      sourceHandle: outcome,
      targetHandle: INPUT_HANDLE,
      type: 'smoothstep',
      // 为同一终点的入边错开拐点，保留可辨认的分支标签。
      pathOptions: {
        stepPosition: 0.25 + (incoming.indexOf(transition) + 1) / (2 * (incoming.length + 1)),
      },
      selectable: false,
      focusable: false,
      label: outcome !== 'next' && step ? branchLabel(step, outcome, live) : undefined,
      labelStyle: { fill: 'var(--foreground)', fontSize: 12, fontWeight: 500 },
      labelBgStyle: { fill: 'var(--card)', stroke: 'var(--border)', strokeWidth: 1 },
      labelBgPadding: edgeLabelPadding,
      labelBgBorderRadius: 5,
      style: { stroke: color, strokeWidth: visited ? 2.5 : 1.4 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
    }
  })

  const handleNodeChanges: OnNodesChange<CanvasNode> = (changes) => {
    const positions = new Map<string, XYPosition>()
    const nextDrag = new Map(dragPositions)
    const nextMeasurements = new Map(measurements)
    let dragChanged = false
    let dimensionsChanged = false
    let selection = selectedId
    for (const change of changes) {
      if (change.type === 'select') {
        if (change.selected) {
          selection = change.id
        } else if (selection === change.id) {
          selection = undefined
        }
      }
      if (change.type === 'dimensions' && change.dimensions) {
        nextMeasurements.set(change.id, change.dimensions)
        dimensionsChanged = true
      }
      if (change.type === 'position' && !simulation) {
        if (change.dragging && change.position) {
          nextDrag.set(change.id, change.position)
          dragChanged = true
        } else {
          const position = change.position ?? nextDrag.get(change.id)
          if (position) {
            positions.set(change.id, position)
          }
          dragChanged = nextDrag.delete(change.id) || dragChanged
        }
      }
    }
    if (dimensionsChanged) {
      setMeasurements(nextMeasurements)
    }
    if (dragChanged) {
      setDragPositions(nextDrag)
    }
    if (positions.size) {
      onMove(positions)
    }
    if (selection !== selectedId) {
      onSelect(selection)
    }
  }

  return (
    <div className="approval-flow-canvas bg-muted/20 min-w-0 overflow-hidden">
      <ReactFlow
        aria-label={m.approval_flow_canvas()}
        ariaLabelConfig={{
          'node.a11yDescription.default': m.approval_flow_node_keys(),
          'node.a11yDescription.keyboardDisabled': m.approval_flow_node_select_keys(),
          'node.a11yDescription.ariaLiveMessage': ({ x, y }) =>
            m.approval_flow_node_moved({ x: Math.round(x), y: Math.round(y) }),
        }}
        nodeTypes={nodeTypes}
        nodes={nodes}
        edges={edges}
        proOptions={{ hideAttribution: true }}
        forceColorMode={resolvedTheme}
        onNodesChange={handleNodeChanges}
        onConnect={(connection) => {
          const transition = toTransition(connection)
          if (transition) {
            onConnect(transition)
          }
        }}
        isValidConnection={(connection) => {
          const transition = toTransition(connection)
          return Boolean(transition && !connectionIssue(workflow, transition))
        }}
        nodesConnectable={!simulation}
        connectOnClick
        edgesReconnectable={false}
        deleteKeyCode={null}
        multiSelectionKeyCode={null}
        selectionKeyCode={null}
        zoomOnScroll={false}
        preventScrolling={false}
        minZoom={0.15}
        maxZoom={2}
        fitView
        fitViewOptions={fitViewOptions}
      >
        <Background color="var(--border)" gap={18} size={1.2} />
        <CanvasControls />
        <MiniMap
          pannable
          zoomable
          ariaLabel={m.approval_flow_minimap()}
          position="bottom-right"
          className="hidden rounded-lg border @[42rem]/approval:block"
          style={{ width: 132, height: 86 }}
          nodeColor="var(--muted-foreground)"
          maskColor="color-mix(in oklch, var(--background) 70%, transparent)"
        />
      </ReactFlow>
    </div>
  )
}
