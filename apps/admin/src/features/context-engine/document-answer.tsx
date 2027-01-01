import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { BookOpenText } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'

import {
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  ContextEvidenceOpenSchema,
  ContextOpenInputSchema,
  ContextReaderCatalogSchema,
  type ContextEntry,
} from '@verluma/contract'

import { Assessment } from './assessment'
import { ReaderCatalog } from './reader-catalog'
import { SourceLocation } from './source-location'

const locator = ContextOpenInputSchema.extend({
  revision: z.string().min(1),
  first: z.int().positive(),
  last: z.int().positive(),
})
const native = ContextEvidenceOpenSchema.extend({
  mode: z.literal('native'),
  revision: z.string().min(1).max(256),
})
const sourceLocator = z.union([locator, native])
const catalog = z.strictObject({
  catalog: ContextReaderCatalogSchema.shape.cursor,
  empty: z.boolean(),
})
const answer = z.object({
  sources: z.array(sourceLocator).max(3),
  inventory: ContextAssessmentSchema.shape.inventory,
  review: ContextAssessmentInputSchema.refine(
    (input) =>
      !!input.previousGeneration &&
      !input.generate &&
      !input.cloudRetrieval &&
      !input.budget &&
      ['summary', 'enumerate', 'statistics'].includes(input.task),
  ).optional(),
})

// 只允许当轮保留定位信息。所有摘录都从当前有权打开的原版本读取。
export function documentLocators(result: unknown) {
  if (result && typeof result === 'object' && 'catalog' in result) {
    return catalog.safeParse(result).data ?? null
  }
  return answer.safeParse(result).data ?? null
}

type Source = z.infer<typeof sourceLocator>
async function read(source: Source, signal: AbortSignal) {
  if ('mode' in source) {
    const item = await orpcClient.contextEngine.readEvidence(
      { ref: source.ref },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) },
    )
    if (item.ref !== source.ref || item.revision !== source.revision) {
      throw new Error(m.context_engine_unavailable())
    }
    return { native: true as const, item, source, text: item.text }
  }
  const entry = await orpcClient.contextEngine.open(
    { ref: source.ref },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) },
  )
  const citation = entry.citations.at(0)
  if (
    !citation ||
    entry.citations.some((c) => c.revision !== source.revision || c.ref !== source.ref) ||
    (entry.citations.length > 1 &&
      (source.first !== citation.anchor.startLine || source.last !== citation.anchor.endLine)) ||
    source.first < citation.anchor.startLine ||
    source.first > source.last ||
    source.last > citation.anchor.endLine
  ) {
    throw new Error(m.context_engine_unavailable())
  }
  const lines = entry.text.split('\n')
  return {
    native: false as const,
    entry,
    source,
    text:
      entry.citations.length > 1
        ? entry.text
        : lines
            .slice(
              source.first - citation.anchor.startLine,
              source.last - citation.anchor.startLine + 1,
            )
            .join('\n'),
  }
}

function Original({ entry, source }: { entry: ContextEntry; source: z.infer<typeof locator> }) {
  const lines = entry.text.split('\n')
  const focus = useRef<HTMLElement>(null)
  useEffect(() => {
    focus.current?.scrollIntoView({ block: 'center' })
  }, [])
  return (
    <div className="space-y-3 text-sm wrap-anywhere">
      <p>{entry.citations[0]?.location}</p>
      <SourceLocation entry={entry} />
      <p className="text-muted-foreground text-xs">
        {m.context_engine_revision()} {source.revision}
      </p>
      {entry.citations.length > 1 ? (
        <>
          <p>{m.context_engine_group()}</p>
          {entry.citations.slice(1).map((citation) => (
            <p key={citation.anchor.startOffset}>{citation.location}</p>
          ))}
          <mark ref={focus} className="whitespace-pre-wrap">
            {entry.text}
          </mark>
        </>
      ) : (
        <p className="whitespace-pre-wrap">
          {lines.map((line, i) => {
            const text = line + '\n'
            const number = entry.citations[0]!.anchor.startLine + i
            return number >= source.first && number <= source.last ? (
              <mark
                key={i}
                ref={number === source.first ? focus : undefined}
                className="bg-amber-200 text-black"
              >
                {text}
              </mark>
            ) : (
              text
            )
          })}
        </p>
      )}
    </div>
  )
}

type Quote = Awaited<ReturnType<typeof read>>
export function DocumentAnswer({ result }: { result: unknown }) {
  const parsed = documentLocators(result)
  if (!parsed) {
    return <p role="status">{m.context_engine_unavailable()}</p>
  }
  if ('catalog' in parsed) {
    return parsed.empty ? null : <ReaderCatalog key={parsed.catalog} cursor={parsed.catalog} />
  }
  if (parsed.review && parsed.inventory) {
    return (
      <div className="space-y-2">
        <Assessment key={JSON.stringify(parsed.review)} localReview={parsed.review} />
      </div>
    )
  }
  const key = JSON.stringify(parsed)
  return <LiveAnswer key={key} locators={key} />
}

function LiveAnswer({ locators }: { locators: string }) {
  const [quotes, setQuotes] = useState<Quote[] | null>([])
  const [detail, setDetail] = useState<Quote | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => {
    const current = answer.safeParse(JSON.parse(locators)).data
    if (!current?.sources.length) {
      return
    }
    const controller = new AbortController()
    pending.current = controller
    let timer: number
    const refresh = async () => {
      try {
        const next = await Promise.all(current.sources.map((s) => read(s, controller.signal)))
        if (controller.signal.aborted) {
          return
        }
        setQuotes(next)
        timer = window.setTimeout(() => void refresh(), 5000)
      } catch {
        if (!controller.signal.aborted) {
          controller.abort()
          setQuotes(null)
          setDetail(null)
        }
      }
    }
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [locators])
  async function open(source: Source) {
    const controller = pending.current
    if (!controller) {
      return
    }
    try {
      const next = await read(source, controller.signal)
      if (!controller.signal.aborted) {
        setDetail(next)
      }
    } catch {
      if (!controller.signal.aborted) {
        controller.abort()
        setQuotes(null)
        setDetail(null)
      }
    }
  }
  if (!quotes) {
    return <p role="status">{m.context_engine_unavailable()}</p>
  }
  return (
    <>
      {quotes.map((quote, i) => {
        const { source, text } = quote
        const location = quote.native
          ? quote.item.title + ' · ' + quote.item.locations[0]!.label
          : quote.entry.citations[0]!.anchor.headingPath.join(' / ') +
            ' · ' +
            quote.source.first +
            '–' +
            quote.source.last
        return (
          <section
            key={source.ref}
            className="my-3 space-y-2 border-s-2 ps-3 text-sm wrap-anywhere"
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-auto max-w-full whitespace-normal"
              onClick={() => void open(source)}
            >
              <BookOpenText />[{i + 1}] {m.context_engine_open({ location })}
            </Button>
            {quote.native ? (
              quote.item.reviewRequired && <p role="status">{m.context_engine_source_review()}</p>
            ) : (
              <>
                <SourceLocation entry={quote.entry} />
                {quote.entry.citations.length > 1 && <p>{m.context_engine_group()}</p>}
              </>
            )}
            <blockquote className="leading-relaxed whitespace-pre-wrap">{text}</blockquote>
          </section>
        )
      })}
      <DetailDrawerShell
        open={!!detail}
        title={m.context_engine_details()}
        onOpenChange={(open) => {
          if (!open) {
            setDetail(null)
          }
        }}
      >
        {detail &&
          (detail.native ? (
            <div className="space-y-3 text-sm wrap-anywhere">
              <p>{detail.item.title}</p>
              <p className="text-muted-foreground text-xs">
                {m.context_engine_revision()} {detail.item.revision}
              </p>
              {detail.item.locations.map((part, index) => (
                <p key={index}>{part.label}</p>
              ))}
              {detail.item.reviewRequired && (
                <p role="status">{m.context_engine_source_review()}</p>
              )}
              <mark className="whitespace-pre-wrap">{detail.text}</mark>
            </div>
          ) : (
            <Original {...detail} />
          ))}
      </DetailDrawerShell>
    </>
  )
}
