import { Can } from '@/components/can'
import { ListEmptyState } from '@/components/list-empty-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { GitCompareArrows } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  ContextTraceInputSchema,
  ContextTraceOutputSchema,
  type ContextTraceOutput,
  type ContextView,
} from '@verluma/contract'

import { contextEnginePermissions } from './access'
import { useEvidenceExpiry } from './assessment'
import { CitationDetail } from './document-search'
import { HistoryButton } from './run-history'
import { SearchTrace } from './search-trace'
import { SourceWarning } from './source-location'
import { ToolOptions } from './tool-layout'

type Panel = NonNullable<ContextTraceOutput['comparison']>
type Pair = { A: Panel; B: Panel }
type Side = keyof Pair
type RunProps = { onRun?: (view: ContextView, elapsedMs: number) => void }
type Strategy = Panel['manifest']['assembly']
const choices = {
  ranked: m.context_engine_trace_ranked,
  layered: m.context_engine_trace_layered,
}

function canDisplay(pair: Pair) {
  return !document.hidden && expires(pair) > Date.now()
}

function expires(pair?: Pair) {
  if (!pair) {
    return Infinity
  }
  return [...pair.A.view.entries, ...pair.B.view.entries].reduce(
    (at, { basis }) => (basis.validTo ? Math.min(at, Date.parse(basis.validTo)) : at),
    Infinity,
  )
}

function Result({ side, pair, budget }: { side: Side; pair: Pair; budget: number }) {
  const { view, manifest } = pair[side]
  const others = new Map(pair[side === 'A' ? 'B' : 'A'].view.entries.map((item) => [item.id, item]))
  const gaps = new Set(
    view.coverage.flatMap(({ result }) => (result.status === 'gap' ? [result.reason] : [])),
  )
  return (
    <Card
      role="region"
      aria-label={m.context_engine_compare_group({ side })}
      className="min-w-0 gap-0 py-0 wrap-anywhere"
    >
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 font-semibold">
            <Badge>{side}</Badge>
            {choices[manifest.assembly]()}
          </h3>
          <span className="text-muted-foreground text-xs">
            {m.context_engine_found({ count: view.entries.length })}
          </span>
        </div>
        <p className="text-muted-foreground text-xs tabular-nums">
          {m.context_engine_compare_usage({ bytes: manifest.bytes, budget })}
        </p>
        <div aria-hidden className="bg-muted h-1.5 overflow-hidden rounded-full">
          <div
            className="bg-primary h-full rounded-full"
            style={{ width: String((manifest.bytes / budget) * 100) + '%' }}
          />
        </div>
        {view.degraded && <p className="text-destructive">{m.context_engine_degraded()}</p>}
        {gaps.has('budget') && <p>{m.context_engine_budget()}</p>}
        {gaps.has('noEvidence') && <p>{m.context_engine_no_evidence()}</p>}
        {gaps.has('unavailable') && <p>{m.context_engine_unavailable()}</p>}
      </div>
      <div className="px-4 pb-3">
        <ToolOptions title={m.context_engine_compare_details()}>
          <SearchTrace trace={{ view, manifest, replayed: false }} budget={budget} />
        </ToolOptions>
      </div>
      {view.entries.map((item, i) => {
        const peer = others.get(item.id)
        const summary = manifest.decisions.some(
          (d) => d.delivered === i + 1 && d.level === 'summary',
        )
        return (
          <article key={item.id} className="min-w-0 space-y-3 border-t p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-muted-foreground text-xs">#{i + 1}</span>
              <Badge variant="secondary">
                {summary ? m.context_engine_trace_summary() : m.context_engine_trace_full()}
              </Badge>
              {!peer ? (
                <Badge>{m.context_engine_compare_only({ side })}</Badge>
              ) : (
                peer.text !== item.text && (
                  <Badge variant="outline">{m.context_engine_compare_diff()}</Badge>
                )
              )}
            </div>
            {item.citations.some(({ source }) => source?.reviewRequired) && <SourceWarning />}
            <CitationDetail entry={item} />
          </article>
        )
      })}
    </Card>
  )
}

function CompareForm({ onRun }: RunProps) {
  const [query, setQuery] = useState('')
  const [variants, setVariants] = useState<Record<Side, { strategy: Strategy; budget: string }>>({
    A: { strategy: 'ranked', budget: '32768' },
    B: { strategy: 'layered', budget: '32768' },
  })
  const [pair, setPair] = useState<Pair>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const pending = useRef<AbortController | null>(null)
  const { A, B } = variants
  const valid = (text: string) => /^[1-9]\d{0,5}$/.test(text) && Number(text) <= 131072
  const warning =
    !valid(A.budget) || !valid(B.budget)
      ? m.context_engine_trace_invalid()
      : A.strategy === B.strategy && A.budget === B.budget
        ? m.context_engine_compare_duplicate()
        : undefined

  function reset(message?: string) {
    pending.current?.abort()
    pending.current = null
    setPair(undefined)
    setBusy(false)
    setError(message)
  }
  useEffect(() => () => pending.current?.abort(), [])
  useEvidenceExpiry(expires(pair), () => {
    if (pair || pending.current) {
      reset(m.context_engine_search_expired())
    }
  })

  async function compare() {
    if (document.hidden || pending.current || warning) {
      return
    }
    const input = ContextTraceInputSchema.safeParse({
      request: { version: 1, task: 'lookup', query, maxInputTokens: Number(A.budget) },
      compare: { left: A.strategy, right: B.strategy, rightBytes: Number(B.budget) },
    })
    if (!input.success) {
      reset(m.context_engine_invalid_text())
      return
    }
    reset()
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    const start = performance.now()
    try {
      const packet = await orpcClient.contextEngine.trace(input.data, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]),
      })
      if (controller.signal.aborted) {
        return
      }
      const result = ContextTraceOutputSchema.safeParse(packet).data
      if (
        !result?.comparison ||
        result.replayed ||
        result.replayId ||
        result.manifest.assembly !== A.strategy ||
        result.comparison.manifest.assembly !== B.strategy ||
        result.manifest.bytes > Number(A.budget) ||
        result.comparison.manifest.bytes > Number(B.budget)
      ) {
        reset(m.context_engine_compare_error())
        return
      }
      const next = { A: { view: result.view, manifest: result.manifest }, B: result.comparison }
      if (!canDisplay(next)) {
        reset(m.context_engine_search_expired())
        return
      }
      setPair(next)
      onRun?.(result.view, Math.round(performance.now() - start))
    } catch (cause) {
      if (!controller.signal.aborted) {
        reset(m.context_engine_compare_error())
        applyServerError(cause)
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  const shared =
    pair?.A.view.entries.filter((a) => pair.B.view.entries.some((b) => a.id === b.id)).length ?? 0
  return (
    <div className="@container grid min-w-0 grid-cols-1 gap-4">
      <Card className="min-w-0 px-4">
        <form
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            void compare()
          }}
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <Label htmlFor="comparison-query">{m.context_engine_search_question()}</Label>
            <HistoryButton />
          </div>
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <Textarea
              id="comparison-query"
              className="max-h-64 min-h-24 resize-y leading-relaxed"
              spellCheck={false}
              maxLength={4096}
              required
              value={query}
              placeholder={m.context_engine_query()}
              onChange={(event) => {
                reset()
                setQuery(event.target.value)
              }}
            />
            <div className="grid min-w-0 gap-4 @3xl:grid-cols-2">
              {(['A', 'B'] as const).map((side) => {
                const { strategy, budget } = variants[side]
                return (
                  <div
                    className="bg-muted/40 grid min-w-0 gap-3 rounded-lg p-3 @sm:grid-cols-2"
                    key={side}
                  >
                    <div className="grid min-w-0 gap-2">
                      <Label htmlFor={'strategy-' + side}>
                        {m.context_engine_compare_strategy({ side })}
                      </Label>
                      <Combobox
                        id={'strategy-' + side}
                        className="w-full"
                        disabled={busy}
                        value={strategy}
                        options={Object.entries(choices).map(([value, label]) => ({
                          value,
                          label: label(),
                        }))}
                        onValueChange={(value) => {
                          reset()
                          setVariants({
                            ...variants,
                            [side]: {
                              budget,
                              strategy:
                                ContextTraceOutputSchema.shape.manifest.shape.assembly.parse(value),
                            },
                          })
                        }}
                      />
                    </div>
                    <div className="grid min-w-0 gap-2">
                      <Label htmlFor={'budget-' + side}>
                        {m.context_engine_compare_budget({ side })}
                      </Label>
                      <Input
                        id={'budget-' + side}
                        inputMode="numeric"
                        className="tabular-nums"
                        aria-invalid={!valid(budget)}
                        value={budget}
                        onChange={(event) => {
                          reset()
                          setVariants({
                            ...variants,
                            [side]: { strategy, budget: event.target.value },
                          })
                        }}
                      />
                    </div>
                    <p className="text-muted-foreground text-xs @sm:col-span-2">
                      {strategy === 'ranked'
                        ? m.context_engine_compare_ranked()
                        : m.context_engine_compare_layered()}
                    </p>
                  </div>
                )
              })}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-muted-foreground min-w-0 flex-1 basis-64 text-xs leading-relaxed">
                {m.context_engine_compare_intro()}
              </p>
              <Button type="submit" disabled={busy || !!warning || !query.trim()}>
                <GitCompareArrows />
                {busy ? m.common_loading() : m.context_engine_compare_run()}
              </Button>
            </div>
            {(warning || error) && (
              <p role="alert" className="text-destructive">
                {warning ?? error}
              </p>
            )}
          </fieldset>
        </form>
      </Card>
      {pair ? (
        <>
          <p role="status" className="text-sm font-medium tabular-nums">
            {m.context_engine_compare_shared({
              both: shared,
              left: pair.A.view.entries.length - shared,
              right: pair.B.view.entries.length - shared,
            })}
          </p>
          <div className="grid grid-cols-1 items-start gap-4 @3xl:grid-cols-2">
            <Result side="A" pair={pair} budget={Number(A.budget)} />
            <Result side="B" pair={pair} budget={Number(B.budget)} />
          </div>
        </>
      ) : (
        <Card className="min-w-0 py-0">
          <ListEmptyState
            illustration="search"
            title={busy ? m.common_loading() : m.context_engine_compare_empty()}
          />
        </Card>
      )}
    </div>
  )
}

export function Comparison(props: RunProps) {
  const access = useAuthStore((state) => authAccessKey(state.auth.user))
  return (
    <Can key={access} permission={contextEnginePermissions} mode="all">
      <CompareForm {...props} />
    </Can>
  )
}
