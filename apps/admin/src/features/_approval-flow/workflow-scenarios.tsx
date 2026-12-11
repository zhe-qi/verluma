import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Check, ChevronDown, CircleAlert, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'

import type { Workflow } from './workflow'
import { formatAmount, resultLabels, stepTitle } from './workflow-labels'
import { exampleScenarios, replayScenario, type SavedScenario, type Scenario } from './workflow-run'

const exampleNames = new Map([
  ['below', m.approval_flow_scenario_below],
  ['equal', m.approval_flow_scenario_equal],
  ['above', m.approval_flow_scenario_above],
  ['manager-rejected', m.approval_flow_scenario_manager_rejected],
  ['finance-rejected', m.approval_flow_scenario_finance_rejected],
])

const replayLabels = {
  passed: m.approval_flow_scenario_passed,
  changed: m.approval_flow_scenario_changed,
  incomplete: m.approval_flow_scenario_incomplete,
}

function scenarioTitle(scenario: Scenario | SavedScenario) {
  return 'title' in scenario ? scenario.title : (exampleNames.get(scenario.id)?.() ?? scenario.id)
}

export function WorkflowScenarios({
  workflow,
  valid,
  saved,
  onRemove,
  storageStatus,
}: {
  workflow: Workflow
  valid: boolean
  saved: SavedScenario[]
  onRemove: (id: string) => boolean
  storageStatus: 'ready' | 'readFailed' | 'writeFailed'
}) {
  const [report, setReport] = useState<{
    workflow: Workflow
    results: Map<string, ReturnType<typeof replayScenario>>
  }>()
  const scenarios = [...exampleScenarios, ...saved]
  const results = report?.workflow === workflow ? report.results : undefined
  const passed = [...(results?.values() ?? [])].filter(({ status }) => status === 'passed').length
  const labels = new Map(workflow.steps.map((step) => [step.id, stepTitle(step)]))
  const pathText = (path: readonly string[]) => path.map((id) => labels.get(id) ?? id).join(' → ')

  function run(items: readonly Scenario[]) {
    if (!valid) {
      return
    }
    const next = new Map(items.length === 1 ? results : undefined)
    for (const scenario of items) {
      next.set(scenario.id, replayScenario(workflow, scenario))
    }
    setReport({ workflow, results: next })
  }

  return (
    <div className="space-y-3 p-4">
      <Button variant="outline" className="w-full" disabled={!valid} onClick={() => run(scenarios)}>
        <Play />
        {m.approval_flow_scenarios_run_all()}
      </Button>
      {!valid && <p className="text-destructive text-xs">{m.approval_flow_run_blocked()}</p>}
      {storageStatus !== 'ready' && (
        <p role="alert" className="text-destructive text-xs">
          {storageStatus === 'readFailed'
            ? m.approval_flow_scenario_read_failed()
            : m.approval_flow_scenario_save_failed()}
        </p>
      )}
      {results && (
        <p role="status" className="text-muted-foreground text-xs tabular-nums">
          {m.approval_flow_scenario_results({ passed, total: results.size })}
        </p>
      )}
      <ul className="space-y-2">
        {scenarios.map((scenario) => {
          const name = scenarioTitle(scenario)
          const result = results?.get(scenario.id)
          return (
            <li key={scenario.id} className="rounded-lg border p-2.5">
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium wrap-break-word">{name}</p>
                  <p className="text-muted-foreground text-xs tabular-nums">
                    {formatAmount(scenario.amount)} ·{' '}
                    {m.approval_flow_scenario_expected({ result: resultLabels[scenario.result]() })}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={!valid}
                  aria-label={m.approval_flow_scenario_run({ name })}
                  onClick={() => run([scenario])}
                >
                  <Play />
                </Button>
                {'title' in scenario && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={m.approval_flow_scenario_delete({ name })}
                    onClick={() => {
                      if (onRemove(scenario.id) && results) {
                        const next = new Map(results)
                        next.delete(scenario.id)
                        setReport({ workflow, results: next })
                      }
                    }}
                  >
                    <Trash2 />
                  </Button>
                )}
              </div>
              {result && (
                <details className="group mt-2 border-t pt-2 text-xs">
                  <summary
                    className="flex cursor-pointer list-none items-center gap-1.5"
                    aria-label={m.approval_flow_scenario_show_result({ name })}
                  >
                    {result.status === 'passed' ? (
                      <Check className="text-success size-3.5" />
                    ) : (
                      <CircleAlert className="text-warning size-3.5" />
                    )}
                    <span className="min-w-0 flex-1">{replayLabels[result.status]()}</span>
                    <ChevronDown className="size-3.5 group-open:rotate-180" />
                  </summary>
                  <dl className="mt-2 space-y-2 wrap-break-word">
                    <div>
                      <dt className="font-medium">{m.approval_flow_scenario_expected_path()}</dt>
                      <dd className="text-muted-foreground">{pathText(scenario.path)}</dd>
                    </div>
                    {result.run && (
                      <div>
                        <dt className="font-medium">{m.approval_flow_scenario_actual_path()}</dt>
                        <dd className="text-muted-foreground">{pathText(result.run.path)}</dd>
                      </div>
                    )}
                    {result.status !== 'incomplete' && (
                      <div>
                        {m.approval_flow_scenario_actual({ result: resultLabels[result.result]() })}
                      </div>
                    )}
                  </dl>
                </details>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
