import { Badge } from '@/components/ui/badge'
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import { m } from '@/paraglide/messages.js'
import { LoaderCircle, TriangleAlert, Wrench } from 'lucide-react'

import type { AiActionableToolError, AiToolCard } from '@verluma/contract'

import { getToolLabel, ToolResultCards, type AiToolTarget } from './tool-result-cards'

const toolStates = {
  pending: m.ai_tool_pending,
  running: m.ai_tool_running,
  succeeded: m.ai_tool_done,
  failed: m.ai_tool_failed,
  cancelled: m.ai_tool_cancelled,
}

export function JsonSummary({ value }: { readonly value: unknown }) {
  return (
    <pre
      className="bg-muted/50 mt-1 max-h-44 overflow-auto rounded p-2 text-xs wrap-anywhere whitespace-pre-wrap"
      dir="ltr"
    >
      {JSON.stringify(value, null, 2)}
    </pre>
  )
}

export function HiddenHistory() {
  return (
    <p className="text-muted-foreground rounded-md border border-dashed px-3 py-2 text-xs">
      {m.ai_tool_hidden()}
    </p>
  )
}

export function Tool({
  name,
  state,
  card,
  input,
  note,
  failure,
  onOpen,
}: {
  readonly name: string
  readonly state: keyof typeof toolStates
  readonly card?: AiToolCard
  readonly input?: unknown
  readonly note?: string
  readonly failure?: AiActionableToolError
  readonly onOpen?: (target: AiToolTarget) => void
}) {
  if (card?.visibility === 'hidden') {
    return <HiddenHistory />
  }
  const args = card?.args ?? input
  const result = card?.result
  const status = card?.executionStatus ?? state
  const candidates = failure?.candidates ?? []
  const missingDict = name === 'findDictTypeByCode' && status === 'succeeded' && result === null
  const resultCard = (result != null || missingDict) && (
    <ToolResultCards toolName={name} result={result} args={args} onOpen={onOpen} />
  )
  const summary = (
    <TraceLine
      status={
        status === 'failed'
          ? 'error'
          : status === 'succeeded' || status === 'cancelled'
            ? undefined
            : status
      }
    >
      <TraceIcon>
        {status === 'running' ? <LoaderCircle className="motion-safe:animate-spin" /> : <Wrench />}
      </TraceIcon>
      <TraceTitle>{getToolLabel(name, args)}</TraceTitle>
      <TraceDescription>
        {failure ? m.ai_execution_failed() : toolStates[status]()}
      </TraceDescription>
      {card && <Badge variant="outline">{m.ai_tool_current()}</Badge>}
    </TraceLine>
  )

  return (
    <div className="min-w-0 space-y-2">
      <Trace>
        {failure ? (
          summary
        ) : (
          <TraceCollapsible>
            <TraceCollapsibleTrigger>{summary}</TraceCollapsibleTrigger>
            <TraceCollapsibleContent className="space-y-2 text-xs">
              {note && <p>{note}</p>}
              {args != null && (
                <div>
                  {m.ai_tool_args()}
                  <JsonSummary value={args} />
                </div>
              )}
              {result != null && (
                <div>
                  {m.ai_tool_summary()}
                  <JsonSummary value={result} />
                </div>
              )}
            </TraceCollapsibleContent>
          </TraceCollapsible>
        )}
      </Trace>
      {resultCard}
      {failure && (
        <div
          role="status"
          className="border-destructive/30 bg-destructive/5 space-y-1.5 rounded-md border px-2.5 py-2 text-xs wrap-anywhere"
        >
          <p className="text-destructive flex items-start gap-1.5 font-medium">
            <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
            {failure.message}
          </p>
          {failure.hint && <p>{failure.hint}</p>}
          {candidates.length > 0 && (
            <div>
              <p className="text-muted-foreground">{m.ai_tool_error_candidates()}</p>
              <ul className="list-inside list-disc">
                {candidates.map(({ id, label, code }) => (
                  <li key={id}>{code ? m.ai_tool_error_candidate({ label, code }) : label}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
