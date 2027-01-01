import { Can } from '@/components/can'
import { ListEmptyState } from '@/components/list-empty-state'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useForm } from '@tanstack/react-form'
import { BookOpenText, Columns2, ListChecks, Search } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  ContextEntrySchema,
  ContextRequestSchema,
  ContextTraceOutputSchema,
  ContextViewSchema,
  type ContextEntry,
  type ContextRequest,
  type ContextTraceOutput,
  type ContextView,
} from '@verluma/contract'

import { useEvidenceExpiry } from './assessment'
import { HistoryButton, type RunSummary } from './run-history'
import { SearchTrace } from './search-trace'
import { SourceLocation, SourceWarning } from './source-location'
import { ToolOptions, ToolPanels } from './tool-layout'

type Gap = Extract<ContextView['coverage'][number]['result'], { status: 'gap' }>
const gaps: Record<Gap['reason'], () => string> = {
  notChecked: m.context_engine_not_checked,
  noEvidence: m.context_engine_no_evidence,
  unavailable: m.context_engine_unavailable,
  conflict: m.context_engine_conflict,
  budget: m.context_engine_budget,
}

// 同一条目的正文和例外可共用引用标识，按原文字节范围区分各处定位。
function citationKey({ ref, anchor }: ContextEntry['citations'][number]) {
  return JSON.stringify([ref, anchor.startOffset, anchor.endOffset])
}

export function CitationDetail({ entry }: { entry: ContextEntry }) {
  return (
    <div className="space-y-4 text-sm wrap-anywhere">
      <p className="leading-relaxed whitespace-pre-wrap">{entry.text}</p>
      <div className="text-muted-foreground space-y-1 text-xs tabular-nums">
        {entry.basis.validFrom && (
          <p>{m.context_engine_from({ date: formatDateTime(entry.basis.validFrom) })}</p>
        )}
        {entry.basis.validTo && (
          <p>{m.context_engine_to({ date: formatDateTime(entry.basis.validTo) })}</p>
        )}
      </div>
      <SourceLocation entry={entry} />
      {entry.citations.map((citation) => {
        const { location, revision, anchor } = citation
        return (
          <div key={citationKey(citation)} className="space-y-1 border-t pt-3 tabular-nums">
            <p className="font-medium">{location}</p>
            {anchor.headingPath.length > 0 && <p>{anchor.headingPath.join(' / ')}</p>}
            <p className="text-muted-foreground text-xs">
              {m.context_engine_span({
                first: anchor.startLine,
                last: anchor.endLine,
                start: anchor.startOffset,
                end: anchor.endOffset,
              })}
            </p>
            <p className="text-muted-foreground text-xs">
              {m.context_engine_revision()} {revision}
            </p>
          </div>
        )
      })}
    </div>
  )
}

function validBudget(value: string) {
  return /^[1-9]\d{0,5}$/.test(value) && Number(value) <= 131072
}

function expiresAt(entries: ContextEntry[], detail?: ContextEntry | 'loading' | null) {
  const to = detail && detail !== 'loading' ? detail.basis.validTo : undefined
  return entries.reduce(
    (at, { basis }) => (basis.validTo ? Math.min(at, Date.parse(basis.validTo)) : at),
    to ? Date.parse(to) : Infinity,
  )
}

function mayDisplay(until: number) {
  return !document.hidden && Date.now() < until
}

export function DocumentSearch({
  onRun,
  onAssess,
  onCompare,
  historyLink,
  returnFocus,
}: {
  onRun: (run: RunSummary) => void
  onAssess: () => void
  onCompare: () => void
  historyLink?: () => void
  returnFocus: boolean
}) {
  const launch = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (returnFocus) {
      launch.current?.focus()
    }
  }, [returnFocus])
  // 查询、结果和引用只在当前页面存活，不写入路由和 Query / Mutation 缓存。
  const [view, setView] = useState<ContextView | null>(null)
  const [trace, setTrace] = useState<ContextTraceOutput | null>(null)
  const [budget, setBudget] = useState('32768')
  const [expired, setExpired] = useState(false)
  const [detail, setDetail] = useState<ContextEntry | 'loading' | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])

  function reset(stale = false) {
    pending.current?.abort()
    pending.current = null
    setTrace(null)
    setView(null)
    setDetail(null)
    setExpired(stale)
  }

  const until = expiresAt(view?.entries ?? [], detail)
  useEvidenceExpiry(until, () => {
    if (view || pending.current) {
      reset(true)
    }
  })

  async function open(id: string, { ref, revision }: ContextEntry['citations'][number]) {
    if (!view || !mayDisplay(until)) {
      reset(true)
      return
    }
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setDetail('loading')
    try {
      const packet = await orpcClient.contextEngine.open({ ref }, { signal: controller.signal })
      if (controller.signal.aborted) {
        return
      }
      const entry = ContextEntrySchema.safeParse(packet).data
      if (
        !entry ||
        entry.id !== id ||
        entry.citations.some((item) => item.ref !== ref || item.revision !== revision) ||
        !mayDisplay(expiresAt(view.entries, entry))
      ) {
        reset(true)
        return
      }
      setDetail(entry)
    } catch (error) {
      if (controller.signal.aborted) {
        return
      }
      reset(true)
      applyServerError(error)
    } finally {
      if (pending.current === controller) {
        pending.current = null
      }
    }
  }

  const form = useForm({
    defaultValues: { version: 1, task: 'lookup', query: '' } as ContextRequest,
    validators: {
      onSubmit: ({ value }) => {
        const result = ContextRequestSchema.safeParse(value)
        if (!result.success) {
          const issue = result.error.issues[0]
          return {
            fields: {
              query:
                issue.code === 'too_big'
                  ? m.context_engine_too_long({ limit: String(issue.maximum) })
                  : m.context_engine_invalid_text(),
            },
          }
        }
      },
    },
    onSubmitMeta: { debug: false, replayId: undefined as string | undefined },
    onSubmit: async ({ value, formApi, meta }) => {
      if (document.hidden) {
        reset(true)
        return
      }
      reset()
      const controller = new AbortController()
      pending.current = controller
      try {
        const options = { signal: controller.signal }
        const request = ContextRequestSchema.parse(value)
        const start = performance.now()
        const packet = meta.debug
          ? await orpcClient.contextEngine.trace(
              { request: { ...request, maxInputTokens: Number(budget) }, replayId: meta.replayId },
              options,
            )
          : await orpcClient.contextEngine.resolve(request, options)
        if (controller.signal.aborted) {
          return
        }
        const debug = meta.debug ? ContextTraceOutputSchema.safeParse(packet).data : undefined
        const next = meta.debug ? debug?.view : ContextViewSchema.safeParse(packet).data
        // 检索、调试和回放共享可见期。先验回包，避免过期正文先渲染一帧再清除。
        if (!next || !mayDisplay(expiresAt(next.entries))) {
          reset(true)
          return
        }
        setTrace(debug ?? null)
        setView(next)
        onRun({
          kind: meta.replayId ? 'replay' : meta.debug ? 'trace' : 'search',
          runId: next.runId,
          count: next.entries.length,
          elapsedMs: performance.now() - start,
        })
      } catch (error) {
        if (!controller.signal.aborted) {
          applyServerError(error, formApi)
        }
      } finally {
        if (pending.current === controller) {
          pending.current = null
        }
      }
    },
  })

  return (
    <>
      <ToolPanels>
        <Card className="min-w-0 px-4">
          <form
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault()
              void form.handleSubmit()
            }}
          >
            <form.Subscribe selector={(state) => state.isSubmitting}>
              {(busy) => (
                <fieldset disabled={busy} className="grid min-w-0 gap-4">
                  <div className="grid gap-4">
                    <FormField
                      form={form}
                      name="query"
                      render={({ field }) => (
                        <FormItem className="min-w-0">
                          <FormLabel>
                            <span aria-hidden>{m.context_engine_search_question()}</span>
                            <span className="sr-only">{m.context_engine_query()}</span>
                          </FormLabel>
                          <FormControl>
                            <Textarea
                              className="max-h-64 min-h-28 resize-y leading-relaxed"
                              placeholder={m.context_engine_query()}
                              required
                              spellCheck={false}
                              value={field.state.value}
                              onKeyDown={(event) => {
                                if (
                                  event.key === 'Enter' &&
                                  !event.shiftKey &&
                                  !event.nativeEvent.isComposing
                                ) {
                                  event.preventDefault()
                                  event.currentTarget.form?.requestSubmit()
                                }
                              }}
                              onChange={(event) => {
                                reset()
                                field.handleChange(event.target.value)
                              }}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <form.Field name="task">
                      {(field) => (
                        <Label className="justify-between leading-relaxed">
                          {m.context_engine_explain()}
                          <Switch
                            disabled={busy}
                            checked={field.state.value === 'explainExport'}
                            onCheckedChange={(checked) => {
                              reset()
                              field.handleChange(checked ? 'explainExport' : 'lookup')
                            }}
                          />
                        </Label>
                      )}
                    </form.Field>
                    <Button type="submit" disabled={busy}>
                      <Search />
                      {busy ? m.common_loading() : m.context_engine_search()}
                    </Button>
                  </div>
                  <Can permission="context:write">
                    <ToolOptions title={m.context_engine_trace_title()}>
                      <div className="grid gap-3">
                        <Label className="flex-wrap justify-between">
                          {m.context_engine_trace_limit()}
                          <Input
                            className="w-28 tabular-nums"
                            inputMode="numeric"
                            value={budget}
                            onChange={(event) => {
                              reset()
                              setBudget(event.target.value)
                            }}
                          />
                        </Label>
                        {validBudget(budget) ? (
                          <p className="text-muted-foreground text-xs">
                            {m.context_engine_search_debug_hint()}
                          </p>
                        ) : (
                          <p role="alert" className="text-destructive text-xs">
                            {m.context_engine_trace_invalid()}
                          </p>
                        )}
                        <Button
                          variant="outline"
                          type="button"
                          disabled={!validBudget(budget)}
                          onClick={() =>
                            void form.handleSubmit({ debug: true, replayId: undefined })
                          }
                        >
                          {m.context_engine_trace()}
                        </Button>
                      </div>
                    </ToolOptions>
                  </Can>
                  <div className="flex flex-wrap items-center justify-center gap-1">
                    <Button ref={launch} type="button" size="sm" variant="ghost" onClick={onAssess}>
                      <ListChecks />
                      {m.context_engine_assess_open()}
                    </Button>
                    <Can permission="context:write">
                      <Button type="button" size="sm" variant="ghost" onClick={onCompare}>
                        <Columns2 />
                        {m.context_engine_compare_title()}
                      </Button>
                    </Can>
                  </div>
                </fieldset>
              )}
            </form.Subscribe>
          </form>
        </Card>
        <Card className="min-w-0 gap-0 divide-y py-0">
          <div className="flex flex-wrap items-center justify-between gap-2 p-4">
            <h2 className="font-semibold">{m.context_engine_search_results()}</h2>
            <HistoryButton historyLink={historyLink} />
            {view && (
              <div role="status" className="text-muted-foreground text-xs tabular-nums">
                {view.degraded && <p className="text-destructive">{m.context_engine_degraded()}</p>}
                {view.coverage.map(({ needId, result }) => (
                  <p key={needId}>
                    {needId === 'selfExport'
                      ? m.context_engine_personal()
                      : result.status === 'supported'
                        ? m.context_engine_found({ count: result.entryIds.length })
                        : gaps[result.reason]()}
                  </p>
                ))}
              </div>
            )}
          </div>
          {trace && (
            <Can permission="context:write">
              <SearchTrace
                trace={trace}
                budget={Number(budget)}
                replay={() => void form.handleSubmit({ debug: true, replayId: trace.replayId })}
              />
            </Can>
          )}
          {!view && (
            <form.Subscribe selector={(state) => state.isSubmitting}>
              {(busy) => (
                <ListEmptyState
                  illustration="search"
                  className="gap-2"
                  title={
                    busy
                      ? m.common_loading()
                      : expired
                        ? m.context_engine_search_expired()
                        : m.context_engine_search_empty()
                  }
                >
                  {!busy && !expired && (
                    <p className="text-muted-foreground max-w-sm text-xs leading-relaxed">
                      {m.context_engine_search_hint()}
                    </p>
                  )}
                </ListEmptyState>
              )}
            </form.Subscribe>
          )}
          {view?.entries.map((entry, index) => (
            <article key={entry.id} className="min-w-0 space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground me-1 font-mono text-xs tabular-nums">
                  #{index + 1}
                </span>
                {entry.citations.map((citation) => (
                  <Button
                    key={citationKey(citation)}
                    size="sm"
                    variant="secondary"
                    disabled={detail !== null}
                    className="h-auto max-w-full py-1 text-start whitespace-normal"
                    onClick={() => void open(entry.id, citation)}
                  >
                    <BookOpenText />
                    <span className="min-w-0 wrap-anywhere">
                      {m.context_engine_open({ location: citation.location })}
                    </span>
                  </Button>
                ))}
              </div>
              {entry.citations.some(({ source }) => source?.reviewRequired) && <SourceWarning />}
              <p className="leading-7 wrap-anywhere whitespace-pre-wrap">{entry.text}</p>
            </article>
          ))}
        </Card>
      </ToolPanels>
      <DetailDrawerShell
        open={detail !== null}
        title={m.context_engine_details()}
        isLoading={detail === 'loading'}
        onOpenChange={(open) => {
          if (!open && detail !== null) {
            pending.current?.abort()
            pending.current = null
            setDetail(null)
          }
        }}
      >
        {detail && detail !== 'loading' && <CitationDetail entry={detail} />}
      </DetailDrawerShell>
    </>
  )
}
