import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { formatDateTime } from '@/lib/format-date'
import { m } from '@/paraglide/messages.js'
import { BookOpenText, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import type { ContextAssessment, ContextEvidence } from '@verluma/contract'

import { operations } from './assessment-form'
import { EnumerationResult } from './enumeration'
import { SourceRegions } from './source-location'

type Label = () => string
type Need = ContextAssessment['decisions'][number]
const states: Record<ContextAssessment['status'] | Need['state'], Label> = {
  evidence: m.context_engine_assess_evidence,
  supported: m.context_engine_assess_supported,
  unchecked: m.context_engine_assess_unchecked,
  refuted: m.context_engine_assess_refuted,
  partial: m.context_engine_assess_partial,
  conflict: m.context_engine_assess_conflict,
  unknown: m.context_engine_assess_unknown,
  stale: m.context_engine_assess_stale,
  unavailable: m.context_engine_assess_unavailable,
}
const gaps: Record<ContextAssessment['gaps'][number], Label> = {
  noEvidence: m.context_engine_assess_gap_none,
  partialScope: m.context_engine_assess_gap_scope,
  sourceChanged: m.context_engine_trace_changed,
  time: m.context_engine_trace_timeout,
  budget: m.context_engine_trace_budget,
  conflict: m.context_engine_assess_conflict,
  review: m.context_engine_assess_gap_review,
  unavailable: m.context_engine_trace_unavailable,
  notChecked: m.context_engine_assess_gap_unchecked,
  notExhaustive: m.context_engine_assess_gap_exhaustive,
  incompatible: m.context_engine_assess_gap_incompatible,
  externalDisabled: m.context_engine_assess_gap_external,
  invalidAnswer: m.context_engine_assess_gap_answer,
  ambiguous: m.context_engine_assess_gap_ambiguous,
  missingReference: m.context_engine_assess_gap_reference,
}
const next: Record<ContextAssessment['next'], Label> = {
  stop: m.context_engine_assess_next_stop,
  clarify: m.context_engine_assess_next_clarify,
  verify: m.context_engine_assess_next_verify,
  retry: m.context_engine_assess_next_retry,
  readBusinessState: m.context_engine_assess_next_business,
  continueBatch: m.context_engine_assess_next_batch,
}
const reasons: Record<ContextAssessment['trace'][number]['reason'], Label> = {
  query: m.context_engine_assess_query,
  aspect: m.context_engine_assess_trace_aspect,
  reference: m.context_engine_assess_trace_reference,
  related: m.context_engine_assess_trace_related,
  exceptions: m.context_engine_assess_trace_exceptions,
  inventory: m.context_engine_assess_need_inventory,
  adapter: m.context_engine_assess_trace_adapter,
}
const purposes: Record<ContextAssessment['meter']['calls'][number]['purpose'], Label> = {
  embed: m.context_engine_assess_embed,
  rerank: m.context_engine_assess_rerank,
  generate: m.context_engine_assess_generate,
}
const sources: Record<ContextEvidence['source'], Label> = {
  document: m.context_engine_assess_source_document,
  observation: m.context_engine_assess_source_observation,
  receipt: m.context_engine_assess_source_receipt,
  record: m.context_engine_assess_source_record,
}
const precision: Record<ContextEvidence['precision'], Label> = {
  exact: m.context_engine_assess_precision_exact,
  approximate: m.context_engine_assess_precision_approximate,
  document: m.context_engine_assess_precision_document,
}

function needName(id: string) {
  const match = /^locate-(\d+)$/.exec(id)
  if (match) {
    return m.context_engine_assess_aspect({ number: match[1]! })
  }
  switch (id) {
    case 'inventory':
      return m.context_engine_assess_need_inventory()
    case 'enumeration':
      return m.context_engine_assess_enumerate()
    case 'calculation':
      return m.context_engine_assess_need_calculation()
    case 'selfExport':
      return m.context_engine_assess_need_export()
    case 'currentBusinessState':
      return m.context_engine_assess_need_business()
    default:
      return id
  }
}

// 统计明细和引文可能包含数百个区域，按需展开，不把未呈现的数据放进路由或共享缓存。
function Rows<T>({
  rows,
  children,
}: {
  rows: T[]
  children: (item: T, index: number) => ReactNode
}) {
  const [limit, setLimit] = useState(8)
  return (
    <>
      {rows.slice(0, limit).map(children)}
      {rows.length > limit && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-fit"
          onClick={() => setLimit(limit + 16)}
        >
          {m.context_engine_assess_more()}
        </Button>
      )}
    </>
  )
}

function Tags({ item }: { item: ContextEvidence }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <Badge variant="secondary">{sources[item.source]()}</Badge>
      <span className="text-muted-foreground">{precision[item.precision]()}</span>
      {item.reviewRequired && (
        <span className="text-destructive">{m.context_engine_source_review()}</span>
      )}
    </div>
  )
}

export function EvidenceDetail({ item }: { item: ContextEvidence }) {
  return (
    <div className="space-y-3 text-sm wrap-anywhere tabular-nums">
      <h3 className="font-medium">{item.title}</h3>
      <Tags item={item} />
      <p className="leading-relaxed whitespace-pre-wrap">{item.text}</p>
      <div className="text-muted-foreground grid gap-1 text-xs">
        <p>{m.context_engine_assess_revision({ revision: item.revision })}</p>
        {item.validFrom && <p>{m.context_engine_from({ date: formatDateTime(item.validFrom) })}</p>}
        {item.validTo && <p>{m.context_engine_to({ date: formatDateTime(item.validTo) })}</p>}
      </div>
      <Rows rows={item.locations}>
        {({ label, range, source }, index) => (
          <section key={index} className="grid gap-2 border-t pt-3">
            <p className="font-medium">{label}</p>
            {range && (
              <p className="text-muted-foreground text-xs">
                {m.context_engine_span({
                  first: range.first,
                  last: range.last,
                  start: range.fromByte,
                  end: range.toByte,
                })}
              </p>
            )}
            {source && <SourceRegions source={source} />}
          </section>
        )}
      </Rows>
    </div>
  )
}

function Measure({ result }: { result: NonNullable<ContextAssessment['calculation']> }) {
  return (
    <section className="bg-muted/40 grid gap-2 rounded-lg p-3">
      <h3 className="text-base font-semibold">
        {m.context_engine_assess_calculation({
          column: result.column,
          operation: operations[result.operation](),
          value: result.value,
          unit: result.unit,
        })}
      </h3>
      {result.filter && (
        <p>
          {result.filter.column} = {result.filter.equals}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        {m.context_engine_assess_calculation_note({
          count: result.denominator,
          scale: result.scale,
        })}
      </p>
      <details>
        <summary className="cursor-pointer font-medium">
          {m.context_engine_assess_calculation_rows()}
        </summary>
        <div className="mt-2 grid gap-1 text-xs">
          <Rows rows={result.inputs}>
            {({ evidenceId, sheet, row, value }, index) => (
              <p key={index}>
                {m.context_engine_assess_row({ id: evidenceId, sheet, row, value })}
              </p>
            )}
          </Rows>
        </div>
      </details>
    </section>
  )
}

export type AssessmentMeter = Pick<ContextAssessment, 'meter' | 'trace' | 'runId' | 'rules'>
export function AssessmentUsage({ result }: { result: AssessmentMeter }) {
  const { meter, trace, runId, rules } = result
  const longest = Math.max(1, ...trace.map((step) => step.elapsedMs))
  return (
    <div className="grid gap-2 border-t pt-3 text-xs">
      <p>
        {m.context_engine_assess_meter_total({
          rounds: meter.rounds,
          candidates: meter.candidates,
          elapsed: meter.elapsedMs,
          calls: meter.calls.length,
          cost: meter.costCny,
        })}
      </p>
      {meter.outstandingCny !== undefined && (
        <p className="font-medium">
          {m.context_engine_assess_outstanding({ cost: meter.outstandingCny })}
        </p>
      )}
      {meter.fallback && <p className="text-destructive">{m.context_engine_assess_fallback()}</p>}
      <details>
        <summary className="cursor-pointer font-medium">{m.context_engine_assess_meter()}</summary>
        <div className="text-muted-foreground mt-2 grid gap-2">
          <p>
            {m.context_engine_assess_meter_size({
              bytes: meter.bytes,
              tokens: meter.inputTokens,
              reserved: meter.reservedTokens,
            })}{' '}
            ·{' '}
            {meter.tokenizer === 'model'
              ? m.context_engine_assess_model_count()
              : m.context_engine_assess_upper_bound()}
          </p>
          {trace.map(({ reason, candidates, added, elapsedMs }, i) => (
            <div key={i} className="grid gap-1.5">
              {m.context_engine_assess_meter_trace({
                reason: reasons[reason](),
                candidates,
                added,
                elapsed: elapsedMs,
              })}
              <div aria-hidden="true" className="bg-muted h-1.5 overflow-hidden rounded-full">
                <div
                  className="bg-primary/70 h-full rounded-full"
                  style={{ width: (elapsedMs / longest) * 100 + '%' }}
                />
              </div>
            </div>
          ))}
          {meter.calls.map(({ model, purpose, input, cached, output, elapsedMs, costCny }, i) => (
            <p key={i}>
              {m.context_engine_assess_meter_call({
                model,
                purpose: purposes[purpose](),
                input,
                cached,
                output,
                elapsed: elapsedMs,
                cost: costCny,
              })}
            </p>
          ))}
          <p>{m.context_engine_assess_meter_rules({ rules, id: runId })}</p>
        </div>
      </details>
    </div>
  )
}

export function AssessmentResults({
  result,
  open,
  recheck,
  continueBatch,
  busy,
}: {
  result: ContextAssessment
  open: (item: ContextEvidence) => void
  recheck: () => void
  continueBatch?: () => void
  busy: boolean
}) {
  const { status, inventory, calculation, decisions } = result
  const quotes = Map.groupBy(result.extracts, (entry) => entry.evidenceId)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [result.runId])
  return (
    <section className="grid min-w-0 gap-3 text-sm wrap-anywhere tabular-nums">
      <Card className="gap-3 px-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="status" className="flex flex-wrap items-center gap-2">
            <h2 ref={heading} tabIndex={-1} className="scroll-mt-24 font-semibold">
              {states[status]()}
            </h2>
            {result.blocked && (
              <Badge variant="destructive">{m.context_engine_assess_blocked()}</Badge>
            )}
          </div>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={recheck}>
            <RefreshCw />
            {m.context_engine_assess_recheck()}
          </Button>
        </div>
        <div className="text-muted-foreground grid gap-1 text-xs">
          <p>
            {m.context_engine_assess_at({
              valid: formatDateTime(result.validAt),
              known: formatDateTime(result.knownAt),
            })}
          </p>
          {result.recheckAt && (
            <p>{m.context_engine_assess_recheck_at({ date: formatDateTime(result.recheckAt) })}</p>
          )}
          {inventory && (
            <p>
              {m.context_engine_assess_inventory(inventory)} ·{' '}
              {inventory.complete
                ? m.context_engine_assess_complete()
                : m.context_engine_assess_incomplete()}
            </p>
          )}
        </div>
        {decisions.length > 0 && (
          <section className="grid gap-2">
            <h3 className="font-medium">{m.context_engine_assess_decision()}</h3>
            <Rows rows={decisions}>
              {(need, index) => (
                <div
                  className={
                    need.blocked
                      ? 'border-destructive/40 bg-destructive/5 grid gap-1 rounded-md border p-3'
                      : 'bg-muted/40 grid gap-1 rounded-md border p-3'
                  }
                  key={index}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{needName(need.needId)}</span>
                    <Badge variant={need.blocked ? 'destructive' : 'secondary'}>
                      {states[need.state]()}
                    </Badge>
                    {need.blocked && (
                      <span className="text-destructive text-xs">
                        {m.context_engine_assess_blocked()}
                      </span>
                    )}
                    <span className="text-muted-foreground text-xs">
                      {need.evidenceIds.join(' · ')}
                    </span>
                  </div>
                  {need.missing.length > 0 && (
                    <p className="text-muted-foreground text-xs">
                      {m.context_engine_assess_missing({
                        items: need.missing.map(needName).join(' · '),
                      })}
                    </p>
                  )}
                </div>
              )}
            </Rows>
          </section>
        )}
        {result.gaps.length > 0 && (
          <section className="grid gap-1">
            <h3 className="font-medium">{m.context_engine_assess_gaps()}</h3>
            <ul className="text-muted-foreground list-disc ps-5 text-sm">
              {[...new Set(result.gaps)].map((gap) => (
                <li key={gap}>{gaps[gap]()}</li>
              ))}
            </ul>
          </section>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <p>{next[result.next]()}</p>
          {continueBatch && (
            <Button type="button" size="sm" disabled={busy} onClick={continueBatch}>
              {m.context_engine_assess_continue()}
            </Button>
          )}
        </div>
        {calculation && <Measure result={calculation} />}
        {result.enumeration && <EnumerationResult result={result} open={open} busy={busy} />}
        <AssessmentUsage result={result} />
      </Card>
      {result.evidence.length > 0 && (
        <>
          <h2 className="mt-1 font-medium">{m.context_engine_assess_sources()}</h2>
          <Rows rows={result.evidence}>
            {({ id, item, background }) => (
              <Card key={id} className="min-w-0 gap-3 px-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-semibold">
                    {id} · {item.title}
                  </h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => open(item)}
                  >
                    <BookOpenText />
                    {m.context_engine_assess_read({ id })}
                  </Button>
                </div>
                <Tags item={item} />
                {background && (
                  <p className="text-muted-foreground text-xs">
                    {m.context_engine_assess_background()}
                  </p>
                )}
                <p className="text-muted-foreground text-xs">{item.locations[0]!.label}</p>
                {quotes.has(id) && !item.reviewRequired && item.precision === 'exact' && (
                  <div className="grid gap-2">
                    <p className="text-muted-foreground text-xs">
                      {m.context_engine_assess_extracts()}
                    </p>
                    {quotes.get(id)!.map(({ quote }, index) => (
                      <blockquote
                        key={index}
                        className="border-s-2 ps-3 leading-relaxed whitespace-pre-wrap"
                      >
                        {quote}
                      </blockquote>
                    ))}
                  </div>
                )}
              </Card>
            )}
          </Rows>
        </>
      )}
    </section>
  )
}
