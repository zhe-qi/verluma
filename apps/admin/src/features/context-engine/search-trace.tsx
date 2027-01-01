import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Activity, RotateCcw } from 'lucide-react'

import type { ContextTraceOutput } from '@verluma/contract'

const steps = {
  scope: m.context_engine_trace_scope,
  search: m.context_engine_trace_search,
  dense: m.context_engine_trace_dense,
  rerank: m.context_engine_trace_rerank,
  verify: m.context_engine_trace_verify,
  compile: m.context_engine_trace_compile,
}
const reasons = {
  budget: m.context_engine_trace_budget,
  capacity: m.context_engine_trace_capacity,
  changed: m.context_engine_trace_changed,
  timeout: m.context_engine_trace_timeout,
  unavailable: m.context_engine_trace_unavailable,
}
const levels = {
  full: m.context_engine_trace_full,
  summary: m.context_engine_trace_summary,
  budget: m.context_engine_trace_budget,
}
const strategies = {
  none: m.context_engine_search_none,
  exact: m.context_engine_search_exact,
  hnsw: () => 'HNSW',
  exactFallback: m.context_engine_search_exact_fallback,
}
function score(value?: number) {
  return value === undefined ? '—' : Number(value.toPrecision(4))
}
function ranking(rank?: number, value?: number) {
  return rank === undefined && value === undefined ? '—' : (rank ?? '—') + ' / ' + score(value)
}

export function SearchTrace({
  trace,
  budget,
  replay,
}: {
  trace: ContextTraceOutput
  budget: number
  replay?: () => void
}) {
  const data = trace.manifest
  const sources = data.retrieval?.sources
  const longest = data.stages.reduce((max, step) => Math.max(max, step.elapsedMs), 1)
  return (
    <section className="min-w-0 space-y-3 p-5 text-xs wrap-anywhere tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium">
          <Activity className="text-muted-foreground size-4" aria-hidden />
          {m.context_engine_trace_stages()}
        </h3>
        <p className="text-muted-foreground">
          {data.backend} · {data.segment} ·{' '}
          {data.assembly === 'ranked'
            ? m.context_engine_trace_ranked()
            : m.context_engine_trace_layered()}{' '}
          · {data.bytes} / {budget} B
        </p>
      </div>
      {data.stages.length > 0 && (
        <ul className="bg-muted/40 grid gap-2.5 rounded-lg p-3">
          {data.stages.map(({ stage, elapsedMs, status }, i) => (
            <li
              key={i}
              className="grid grid-cols-[6rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1"
            >
              <span>{steps[stage]()}</span>
              <div aria-hidden className="bg-muted h-1.5 overflow-hidden rounded-full">
                <div
                  className={
                    status === 'ok'
                      ? 'bg-primary/75 h-full rounded-full'
                      : 'bg-destructive h-full rounded-full'
                  }
                  style={{ width: String((elapsedMs / longest) * 100) + '%' }}
                />
              </div>
              <span className="min-w-12 text-end">{elapsedMs} ms</span>
              {status !== 'ok' && (
                <strong className="text-destructive col-span-full">{reasons[status]()}</strong>
              )}
            </li>
          ))}
        </ul>
      )}
      {data.retrieval && <p>{m.context_engine_trace_plan(data.retrieval)}</p>}
      {sources && (
        <p>
          {m.context_engine_trace_sources({ ...sources, strategy: strategies[sources.strategy]() })}
        </p>
      )}
      {data.retrieval?.fallback && <p role="status">{m.context_engine_trace_fallback()}</p>}
      {trace.replayed && <p role="status">{m.context_engine_replayed()}</p>}
      {data.retried && <p>{m.context_engine_trace_retried()}</p>}
      {data.decisions.length > 0 && (
        <details open className="space-y-2">
          <summary className="cursor-pointer text-sm font-medium">
            {m.context_engine_trace_decisions()}
          </summary>
          <p className="text-muted-foreground">{m.context_engine_trace_help()}</p>
          <div className="max-h-64 overflow-auto rounded-lg border">
            <table
              aria-label={m.context_engine_trace_decisions()}
              className="w-full text-start text-xs whitespace-nowrap [&_td]:px-3 [&_th]:px-3 [&_th]:text-start"
            >
              <thead className="bg-muted sticky top-0">
                <tr>
                  {[
                    m.context_engine_trace_order,
                    m.context_engine_trace_search,
                    m.context_engine_trace_dense,
                    m.context_engine_trace_fusion,
                    m.context_engine_trace_rerank,
                    m.context_engine_trace_delivery,
                  ].map((label) => (
                    <th key={label()} className="py-2">
                      {label()}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.decisions.map((row) => (
                  <tr key={row.position} className="border-t">
                    <td className="py-2">{row.position}</td>
                    <td>{ranking(row.rank, row.score)}</td>
                    <td>{ranking(row.denseRank, row.denseScore)}</td>
                    <td>{ranking(row.fusionRank, row.fusionScore)}</td>
                    <td>{score(row.rerankScore)}</td>
                    <td>
                      {row.delivered && '#' + row.delivered + ' '}
                      {levels[row.level]()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {trace.replayId && replay && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" type="button" onClick={replay}>
            <RotateCcw aria-hidden />
            {m.context_engine_replay()}
          </Button>
          <span className="text-muted-foreground text-xs">{m.context_engine_replay_hint()}</span>
        </div>
      )}
    </section>
  )
}
