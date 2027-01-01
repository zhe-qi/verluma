import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useForm } from '@tanstack/react-form'
import { BookOpenText, CircleCheck, CircleDashed, CircleX, Layers3, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'

import {
  ContextEntrySchema,
  ContextInspectInputSchema,
  ContextInspectOutputSchema,
  type ContextEntry,
  type ContextInspectOutput,
} from '@verluma/contract'

import { useEvidenceExpiry } from './assessment'
import { CitationDetail } from './document-search'
import { PdfPicker, PdfReader, pdfRegions, type PdfFile } from './pdf-reader'

const states: Record<ContextInspectOutput['state'], () => string> = {
  requested: m.context_engine_inspect_requested,
  current: m.context_engine_inspect_current,
  superseded: m.context_engine_inspect_superseded,
  withdrawn: m.context_engine_inspect_withdrawn,
}
export const stageLabels: Record<ContextInspectOutput['parse']['status'], () => string> = {
  pending: m.context_engine_inspect_pending,
  running: m.context_engine_inspect_running,
  retryable: m.context_engine_inspect_retryable,
  failed: m.context_engine_inspect_failed_state,
  done: m.context_engine_inspect_done,
}

type Inspection = ContextInspectOutput & { pages: number[]; pdf?: PdfFile }
type InspectMode =
  | { includeChunks: false }
  | { includeChunks: true; revisionId: string; pages: number[]; pdf?: PdfFile }
const limit = 10

const terms = {
  pending: m.context_engine_inspect_pending,
  ready: m.context_engine_inspect_terms_ready,
  outdated: m.context_engine_inspect_terms_outdated,
}
const modes = {
  auto: m.context_engine_search_auto,
  exact: m.context_engine_search_exact,
  hnsw: () => 'HNSW',
}

function SearchProgress({ search }: { search: NonNullable<ContextInspectOutput['search']> }) {
  const { vector } = search
  return (
    <section
      role="status"
      className="min-w-0 space-y-2 border-t pt-4 text-xs leading-relaxed tabular-nums"
    >
      <p className="text-sm font-medium">
        {m.context_engine_inspect_terms({ state: terms[search.terms](), chunks: search.chunks })}
      </p>
      <p className="text-muted-foreground text-xs">
        {search.tantivy
          ? m.context_engine_inspect_tantivy()
          : m.context_engine_inspect_no_tantivy()}
      </p>
      {vector && (
        <>
          <p>
            {m.context_engine_inspect_vector_model({
              ...vector,
              provider:
                vector.provider === 'siliconflow' ? m.context_engine_search_siliconflow() : 'BGE',
              mode: modes[vector.mode](),
            })}
          </p>
          <p>
            {vector.allowed
              ? m.context_engine_inspect_vector_allowed()
              : m.context_engine_inspect_vector_denied()}
          </p>
          <p>{m.context_engine_inspect_vector_progress(vector)}</p>
          {vector.ready + vector.pending > 0 && (
            <progress
              className="accent-primary h-1.5 w-full overflow-hidden rounded-full"
              aria-label={m.context_engine_inspect_vector_progress(vector)}
              value={vector.ready}
              max={vector.ready + vector.pending}
            />
          )}
          <p className={vector.failed || vector.uncertain ? 'text-destructive' : undefined}>
            {m.context_engine_inspect_vector_batches(vector)} · {vector.elapsedMs} ms
          </p>
          <p>{m.context_engine_inspect_vector_usage(vector)}</p>
        </>
      )}
    </section>
  )
}

function matchesInspection(result: ContextInspectOutput, mode: InspectMode) {
  const { chunks, oversized, next, revisionId, state } = result
  if (!mode.includeChunks) {
    return !chunks.length && !oversized && next === undefined
  }
  if (state !== 'current' || revisionId !== mode.revisionId) {
    return false
  }
  const after = mode.pages.at(-1) ?? -1
  const last = oversized?.ordinal ?? chunks.at(-1)?.ordinal
  if (
    last === undefined ||
    !ContextInspectInputSchema.shape.after.safeParse(last).success ||
    (next !== undefined && next !== last)
  ) {
    return false
  }
  // 契约已校验占位独占整页和原文字节范围。页首还必须紧接上次提交的游标。
  if (oversized) {
    return oversized.ordinal === after + 1
  }
  return (
    chunks.length <= limit &&
    // 同一序号可关联不同父证据，不能拆到两页或退回上一页。
    chunks.every(
      ({ ordinal, entry }, index) =>
        (index === 0
          ? ordinal === after + 1
          : ordinal === chunks[index - 1]!.ordinal || ordinal === chunks[index - 1]!.ordinal + 1) &&
        entry.citations.every((citation) => citation.revision === revisionId),
    )
  )
}

function ChunkPage({
  result,
  anchors,
  openPage,
  navigate,
  invalidate,
}: {
  result: Inspection
  anchors: RefObject<Array<HTMLHeadingElement | null>>
  openPage: (number: number) => void
  navigate: (pages: number[]) => void
  invalidate: () => void
}) {
  const page = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [expanded, setExpanded] = useState<{ id: string; entry?: ContextEntry }>()
  useEffect(() => {
    heading.current?.focus()
    // 超长分块没有可展开的正文，矮屏也要能同时看到范围和翻页入口。
    if (result.oversized) {
      page.current?.scrollIntoView({ block: 'nearest' })
    }
    return () => pending.current?.abort()
  }, [result.oversized])

  async function toggle(child: ContextEntry) {
    pending.current?.abort()
    if (expanded?.id === child.id) {
      setExpanded(undefined)
      return
    }
    const controller = new AbortController()
    pending.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    setExpanded({ id: child.id })
    try {
      const { ref } = child.citations[0]!
      const parent = await orpcClient.contextEngine.open({ ref }, { signal })
      signal.throwIfAborted()
      const fresh = ContextEntrySchema.safeParse(parent)
      if (
        !fresh.success ||
        fresh.data.id !== child.id ||
        fresh.data.citations.some((c) => c.ref !== ref || c.revision !== result.revisionId)
      ) {
        invalidate()
        return
      }
      setExpanded({ id: child.id, entry: fresh.data })
    } catch (error) {
      if (!controller.signal.aborted) {
        invalidate()
        applyServerError(error)
      }
    }
  }

  // 子块的引用包含序号，同一父证据的引用可能不同。只在本页提供一个入口，重新展开时再次核权。
  const { chunks, oversized, pages, next } = result
  const groups = Map.groupBy(chunks, ({ entry }) => entry.id)
  return (
    <div
      ref={page}
      className="bg-muted/30 grid min-w-0 content-start gap-3 border-t p-4 tabular-nums md:overflow-y-auto md:border-s md:border-t-0 md:p-5"
    >
      <div className="md:bg-background flex flex-wrap items-center justify-between gap-2 md:sticky md:-top-5 md:z-10 md:-mx-5 md:-mt-5 md:border-b md:px-5 md:py-3">
        <h3 ref={heading} tabIndex={-1} className="scroll-mt-3 font-semibold">
          {m.context_engine_inspect_page({ page: pages.length + 1 })}
        </h3>
        {chunks.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {chunks.map(({ ordinal, entry }, index) => {
              const label = m.context_engine_inspect_jump({
                number: ordinal + 1,
                location: entry.citations[0]!.location,
              })
              return (
                <Button
                  key={JSON.stringify([ordinal, entry.id])}
                  size="xs"
                  variant="outline"
                  aria-label={label}
                  title={label}
                  onClick={() => {
                    const anchor = anchors.current[index]
                    anchor?.focus({ preventScroll: true })
                    anchor?.scrollIntoView({ block: 'start' })
                  }}
                >
                  {ordinal + 1}
                </Button>
              )
            })}
          </div>
        )}
        {oversized && (
          <h4 className="font-medium">
            {m.context_engine_inspect_chunk({ number: oversized.ordinal + 1 })}
          </h4>
        )}
      </div>
      {oversized ? (
        <p role="status">
          {m.context_engine_inspect_oversized({
            start: oversized.startOffset,
            end: oversized.endOffset,
          })}
        </p>
      ) : (
        <p role="status" className="text-muted-foreground text-xs leading-relaxed">
          {m.context_engine_inspect_fragment()}
        </p>
      )}
      {chunks.map((chunk, index) => {
        const { ordinal, entry } = chunk
        const group = groups.get(entry.id)!
        const last = group.at(-1) === chunk
        const open = last && expanded?.id === entry.id
        return (
          <section
            key={JSON.stringify([ordinal, entry.id])}
            className="bg-background focus-within:border-primary/50 min-w-0 space-y-3 rounded-xl border p-4"
          >
            <h4
              ref={(node) => {
                anchors.current[index] = node
              }}
              tabIndex={-1}
              className="text-primary flex scroll-mt-5 items-center gap-2 font-medium md:scroll-mt-32"
            >
              <Layers3 className="size-4" />
              {m.context_engine_inspect_chunk({ number: ordinal + 1 })}
            </h4>
            {result.pdf && (
              <div className="flex flex-wrap gap-1">
                {[...new Set(pdfRegions(entry).map(({ page }) => page))].map((number) => (
                  <Button key={number} size="xs" variant="outline" onClick={() => openPage(number)}>
                    <BookOpenText />
                    {m.context_engine_pdf_jump({ page: number })}
                  </Button>
                ))}
              </div>
            )}
            <CitationDetail entry={entry} />
            {last && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-expanded={open}
                onClick={() => void toggle(group[0]!.entry)}
              >
                {open
                  ? m.context_engine_inspect_close_parent()
                  : m.context_engine_inspect_open_parent()}
              </Button>
            )}
            {open &&
              (expanded.entry ? (
                <div className="bg-muted/40 border-primary/50 rounded-lg border-s-2 p-3">
                  <CitationDetail entry={expanded.entry} />
                </div>
              ) : (
                <p role="status">{m.common_loading()}</p>
              ))}
          </section>
        )
      })}
      <div className="flex flex-wrap justify-between gap-2 border-t pt-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!pages.length}
          onClick={() => navigate(pages.slice(0, -1))}
        >
          {m.context_engine_library_previous()}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={next === undefined}
          onClick={() => next !== undefined && navigate([...pages, next])}
        >
          {m.context_engine_library_next()}
        </Button>
      </div>
    </div>
  )
}

export function BuildInspector({
  documentId,
  buildId,
  close,
  retry,
}: {
  documentId: string
  buildId: string
  close: () => void
  retry: (id: string) => void
}) {
  const [result, setResult] = useState<Inspection | null>(null)
  const anchors = useRef<Array<HTMLHeadingElement | null>>([])
  const viewer = useRef<HTMLDivElement>(null)
  const [pdfPage, setPdfPage] = useState<number>()
  const [unavailable, setUnavailable] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const validUntil =
    result?.chunks.reduce(
      (at, { entry }) => (entry.basis.validTo ? Math.min(at, Date.parse(entry.basis.validTo)) : at),
      Infinity,
    ) ?? Infinity
  useEvidenceExpiry(validUntil, () => {
    pending.current?.abort()
    setResult(null)
  })
  useEffect(() => () => pending.current?.abort(), [])
  function invalidate() {
    setResult(null)
    setUnavailable(true)
  }
  const form = useForm({
    defaultValues: { documentId, buildId },
    onSubmitMeta: { includeChunks: false } as InspectMode,
    validators: {
      onSubmit: ({ value }) => {
        const errors: Partial<Record<keyof typeof value, string>> = {}
        for (const name of ['documentId', 'buildId'] as const) {
          if (!ContextInspectInputSchema.shape[name].safeParse(value[name]).success) {
            errors[name] = m.context_engine_invalid_id()
          }
        }
        return Object.keys(errors).length ? { fields: errors } : undefined
      },
    },
    onSubmit: async ({ value, meta, formApi }) => {
      setUnavailable(false)
      setPdfPage(undefined)
      setResult(null)
      pending.current?.abort()
      const controller = new AbortController()
      pending.current = controller
      try {
        const after = meta.includeChunks ? meta.pages.at(-1) : undefined
        const packet = await orpcClient.contextEngine.inspect(
          {
            ...value,
            includeChunks: meta.includeChunks,
            ...(meta.includeChunks && {
              after,
              limit,
              ...(meta.pdf && { pdfSha256: meta.pdf.digest }),
            }),
          },
          { signal: controller.signal },
        )
        if (controller.signal.aborted) {
          return
        }
        const next = ContextInspectOutputSchema.safeParse(packet).data
        if (
          !next ||
          !matchesInspection(next, meta) ||
          next.chunks.some(
            ({ entry }) => entry.basis.validTo && Date.parse(entry.basis.validTo) <= Date.now(),
          ) ||
          (meta.includeChunks && meta.pdf && next.pdfMatches === undefined)
        ) {
          invalidate()
          return
        }
        const pdf =
          meta.includeChunks && meta.pdf && next.pdfMatches === true ? meta.pdf : undefined
        setResult({ ...next, pages: meta.includeChunks ? meta.pages : [], pdf })
      } catch (error) {
        if (!controller.signal.aborted) {
          invalidate()
          applyServerError(error, formApi)
        }
      }
    },
  })
  const reading = Boolean(result?.oversized || result?.chunks.length)
  const selected = Boolean(documentId && buildId)
  const firstPage = result?.chunks.flatMap(({ entry }) => pdfRegions(entry))[0]?.page
  const preview = result?.pdf && firstPage ? result.pdf : undefined
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          close()
        }
      }}
    >
      <DialogContent
        className={cn(
          'max-h-[90dvh] grid-cols-1 gap-0 overflow-y-auto p-0 sm:max-w-lg',
          reading &&
            'md:h-[88dvh] md:max-w-[min(74rem,96vw)] md:grid-cols-[minmax(17rem,30%)_minmax(0,1fr)] md:grid-rows-[auto_minmax(0,1fr)] md:overflow-hidden',
          preview && 'md:max-w-[min(90rem,96vw)] md:grid-cols-2',
        )}
      >
        <DialogHeader className="col-span-full border-b p-5 pe-10">
          <DialogTitle className="flex items-center gap-2">
            <BookOpenText className="size-4" />
            {m.context_engine_inspect()}
          </DialogTitle>
          <DialogDescription>
            {selected ? m.context_engine_inspect_selected() : m.context_engine_inspect_hint()}
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-5 p-5 wrap-anywhere md:overflow-y-auto">
          {result && preview && firstPage && (
            <Can permission="context:read">
              <div ref={viewer} tabIndex={-1} className="scroll-mt-3 outline-none">
                <PdfReader
                  file={preview}
                  chunks={result.chunks}
                  page={pdfPage ?? firstPage}
                  selectPage={setPdfPage}
                  close={() => setResult({ ...result, pdf: undefined, pdfMatches: undefined })}
                  back={(index) => {
                    const heading = anchors.current[index]
                    heading?.focus({ preventScroll: true })
                    heading?.scrollIntoView({ block: 'start' })
                  }}
                />
              </div>
            </Can>
          )}
          <form
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault()
              void form.handleSubmit({ includeChunks: false })
            }}
          >
            <form.Subscribe selector={(s) => s.isSubmitting}>
              {(busy) => (
                <fieldset disabled={busy} className="grid min-w-0 gap-3">
                  <details open={!selected} className="min-w-0">
                    <summary
                      className={
                        selected ? 'text-muted-foreground cursor-pointer text-xs' : 'hidden'
                      }
                    >
                      {m.context_engine_document()} · {m.context_engine_build()}
                    </summary>
                    <div className={cn('grid min-w-0 gap-3', selected && 'mt-3')}>
                      {(['documentId', 'buildId'] as const).map((name) => (
                        <FormField
                          key={name}
                          name={name}
                          form={form}
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>
                                {name === 'documentId'
                                  ? m.context_engine_document()
                                  : m.context_engine_build()}
                              </FormLabel>
                              <FormControl>
                                <Input
                                  required
                                  value={field.state.value}
                                  onBlur={field.handleBlur}
                                  spellCheck={false}
                                  onChange={(event) => {
                                    setResult(null)
                                    setUnavailable(false)
                                    field.handleChange(event.target.value)
                                  }}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      ))}
                    </div>
                  </details>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" variant={result ? 'outline' : 'default'}>
                      <RefreshCw className={busy ? 'animate-spin' : undefined} />
                      {busy ? m.common_loading() : m.context_engine_inspect_refresh()}
                    </Button>
                    {result?.state === 'current' && (
                      <Can permission="context:read">
                        <Button
                          type="button"
                          onClick={() =>
                            void form.handleSubmit({
                              includeChunks: true,
                              revisionId: result.revisionId,
                              pages: [],
                            })
                          }
                        >
                          <Layers3 />
                          {m.context_engine_inspect_chunks()}
                        </Button>
                      </Can>
                    )}
                  </div>
                </fieldset>
              )}
            </form.Subscribe>
          </form>
          {result && firstPage && !preview && (
            <Can permission="context:read">
              <PdfPicker
                mismatch={result.pdfMatches === false}
                verify={(pdf) =>
                  void form.handleSubmit({
                    includeChunks: true,
                    revisionId: result.revisionId,
                    pages: result.pages,
                    pdf,
                  })
                }
              />
            </Can>
          )}
          {unavailable && (
            <p role="alert" className="text-destructive">
              {m.context_engine_unavailable()}
            </p>
          )}
          {result && (
            <div className="grid min-w-0 gap-3 text-sm wrap-anywhere">
              <div role="status" className="space-y-3">
                <p className="font-semibold">{states[result.state]()}</p>
                <p className="text-muted-foreground text-xs">
                  {m.context_engine_revision()} {result.revisionId}
                </p>
                {(['parse', 'index'] as const).map((key) => {
                  const { status, attempt } = result[key]
                  const Icon =
                    status === 'done' ? CircleCheck : status === 'failed' ? CircleX : CircleDashed
                  return (
                    <div key={key} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex items-center gap-2">
                        <Icon
                          className={cn(
                            'size-4 text-muted-foreground',
                            status === 'done' && 'text-emerald-600 dark:text-emerald-400',
                            status === 'failed' && 'text-destructive',
                          )}
                        />
                        {key === 'parse'
                          ? m.context_engine_inspect_parse()
                          : m.context_engine_inspect_index()}
                      </span>
                      <span
                        className={cn(
                          'text-xs text-muted-foreground',
                          status === 'failed' && 'text-destructive',
                        )}
                      >
                        {stageLabels[status]()} ·{' '}
                        {m.context_engine_inspect_attempt({ count: attempt })}
                      </span>
                    </div>
                  )
                })}
              </div>
              {result.search && <SearchProgress search={result.search} />}
              {result.state === 'requested' &&
                (result.parse.status === 'failed' || result.index.status === 'failed') && (
                  <>
                    <p>{m.context_engine_inspect_failed()}</p>
                    <Button variant="outline" onClick={() => retry(form.state.values.documentId)}>
                      {m.context_engine_inspect_retry()}
                    </Button>
                  </>
                )}
            </div>
          )}
        </div>
        {result && reading && (
          <Can permission="context:read">
            <ChunkPage
              key={result.pages.length}
              result={result}
              anchors={anchors}
              openPage={(number) => {
                setPdfPage(number)
                viewer.current?.focus({ preventScroll: true })
                viewer.current?.scrollIntoView({ block: 'start' })
              }}
              invalidate={invalidate}
              navigate={(pages) =>
                void form.handleSubmit({
                  includeChunks: true,
                  revisionId: result.revisionId,
                  pages,
                  pdf: result.pdf,
                })
              }
            />
          </Can>
        )}
      </DialogContent>
    </Dialog>
  )
}
