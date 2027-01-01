import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { TriangleAlert } from 'lucide-react'
import { useState } from 'react'

import type { ContextEntry, ContextLocation } from '@verluma/contract'

type Region = ContextLocation['regions'][number]
const roles: Record<NonNullable<Region['role']>, () => string> = {
  heading: m.context_engine_source_heading,
  paragraph: m.context_engine_source_paragraph,
  footnote: m.context_engine_source_footnote,
  caption: m.context_engine_source_caption,
  table: m.context_engine_source_table,
  figure: m.context_engine_source_figure,
}

function percent(value: number) {
  return String(Math.round(value * 10_000) / 100)
}

function describe(region: Region) {
  switch (region.kind) {
    case 'text':
      return []
    case 'cells':
      return [
        m.context_engine_source_cells({
          sheet: region.sheet,
          first: region.startRow,
          last: region.endRow,
          start: region.startColumn,
          end: region.endColumn,
        }),
      ]
    case 'page': {
      const [left, top, right, bottom] = region.box
      return [
        m.context_engine_source_page({ page: region.page }),
        region.method === 'ocr' ? m.context_engine_source_ocr() : m.context_engine_source_native(),
        ...(region.confidence === undefined
          ? []
          : [m.context_engine_source_score({ score: percent(region.confidence) })]),
        m.context_engine_source_box({
          left: percent(left),
          top: percent(top),
          right: percent(right),
          bottom: percent(bottom),
        }),
      ]
    }
    case 'slide':
    case 'paragraph':
      return [
        region.kind === 'slide'
          ? m.context_engine_source_slide({ slide: region.slide, shape: region.shape })
          : m.context_engine_source_block({ number: region.paragraph }),
        ...(region.tableRow === undefined
          ? []
          : [m.context_engine_source_table_row({ row: region.tableRow })]),
      ]
  }
}

export function SourceWarning() {
  return (
    <p role="status" className="text-destructive flex items-start gap-1.5 font-medium">
      <TriangleAlert aria-hidden className="size-4 shrink-0" />
      {m.context_engine_source_review()}
    </p>
  )
}

const batch = 8
export function SourceRegions({ source }: { source: ContextLocation }) {
  const [limit, setLimit] = useState(batch)
  const { regions, format, reviewRequired } = source
  return (
    <section className="min-w-0 space-y-2 border-t pt-3 text-xs wrap-anywhere tabular-nums">
      <p className="font-medium">
        {m.context_engine_source_area({ format: format.toUpperCase(), count: regions.length })}
      </p>
      {reviewRequired && <SourceWarning />}
      <ol className="text-muted-foreground space-y-2">
        {regions.slice(0, limit).map((region) => (
          <li key={region.firstLine} className="border-s-2 ps-2 leading-relaxed">
            {[
              m.context_engine_source_lines({ first: region.firstLine, last: region.lastLine }),
              ...(region.role ? [roles[region.role]()] : []),
              ...describe(region),
            ].join(' · ')}
          </li>
        ))}
      </ol>
      {limit < regions.length && (
        <Button type="button" size="sm" variant="outline" onClick={() => setLimit(limit + batch)}>
          {m.context_engine_source_more({ count: Math.min(batch, regions.length - limit) })}
        </Button>
      )}
    </section>
  )
}

export function SourceLocation({ entry }: { entry: ContextEntry }) {
  return (
    <>
      {entry.citations.map(
        ({ revision, anchor, source }) =>
          source && (
            <SourceRegions
              key={JSON.stringify([entry.id, revision, anchor.startOffset, anchor.endOffset])}
              source={source}
            />
          ),
      )}
    </>
  )
}
