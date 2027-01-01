import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { m } from '@/paraglide/messages.js'
import { FileSearch, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { ContextEntry, ContextInspectOutput } from '@verluma/contract'

type Chunks = ContextInspectOutput['chunks']
export type PdfFile = { blob: Blob; digest: string }

export function pdfRegions(entry: ContextEntry) {
  return entry.citations.flatMap(({ source }) =>
    source?.format === 'pdf' ? source.regions.filter((region) => region.kind === 'page') : [],
  )
}

export function PdfPicker({
  mismatch,
  verify,
}: {
  mismatch: boolean
  verify: (file: PdfFile) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const checking = useRef<AbortController | null>(null)
  const [invalid, setInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => () => checking.current?.abort(), [])

  async function choose(file: File) {
    checking.current?.abort()
    const controller = new AbortController()
    checking.current = controller
    setBusy(true)
    setInvalid(false)
    try {
      if (!file.size || file.size > 16 * 1024 * 1024) {
        setInvalid(true)
        return
      }
      // 使用同一份内存快照核验和预览，避免用户在选择后替换本地文件。
      const bytes = await file.arrayBuffer()
      if (new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
        setInvalid(true)
        return
      }
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex()
      if (!controller.signal.aborted && !document.hidden) {
        verify({ blob: new Blob([bytes], { type: 'application/pdf' }), digest })
      }
    } catch {
      setInvalid(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid min-w-0 gap-2 border-t pt-4 text-xs">
      <Input
        ref={input}
        type="file"
        className="hidden"
        aria-label={m.context_engine_pdf_choose()}
        accept=".pdf,application/pdf"
        disabled={busy}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) {
            void choose(file)
          }
        }}
      />
      {navigator.pdfViewerEnabled ? (
        <Button
          variant="outline"
          size="sm"
          className="w-fit max-w-full"
          disabled={busy}
          onClick={() => input.current?.click()}
        >
          <FileSearch />
          {busy ? m.common_loading() : m.context_engine_pdf_choose()}
        </Button>
      ) : (
        <p>{m.context_engine_pdf_unsupported()}</p>
      )}
      <p className="text-muted-foreground leading-relaxed">{m.context_engine_pdf_hint()}</p>
      {(invalid || mismatch) && (
        <p role="alert" className="text-destructive">
          {invalid ? m.context_engine_pdf_bad() : m.context_engine_pdf_mismatch()}
        </p>
      )}
    </div>
  )
}

export function PdfReader({
  file,
  chunks,
  page,
  selectPage,
  back,
  close,
}: {
  file: PdfFile
  chunks: Chunks
  page: number
  selectPage: (page: number) => void
  back: (index: number) => void
  close: () => void
}) {
  const [url, setUrl] = useState<string>()
  const [selected, setSelected] = useState<number>()
  useEffect(() => {
    const objectUrl = URL.createObjectURL(file.blob)
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  const groups = chunks.map(({ ordinal, entry }, index) => ({
    ordinal,
    index,
    regions: pdfRegions(entry),
  }))
  const pages = [...new Set(groups.flatMap(({ regions }) => regions.map((r) => r.page)))].sort(
    (a, b) => a - b,
  )
  const visible = groups
    .map(({ regions, ...rest }) => ({ ...rest, regions: regions.filter((r) => r.page === page) }))
    .filter(({ regions }) => regions.length)
  const title = m.context_engine_pdf_original({ page })
  return (
    <section className="grid min-w-0 gap-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        <Button size="sm" variant="ghost" onClick={close}>
          <X />
          {m.context_engine_pdf_close()}
        </Button>
      </div>
      {pages.length > 1 && (
        <div className="flex max-h-24 flex-wrap gap-1 overflow-auto">
          {pages.map((number) => (
            <Button
              key={number}
              size="xs"
              variant={number === page ? 'default' : 'outline'}
              aria-pressed={number === page}
              onClick={() => selectPage(number)}
            >
              {m.context_engine_source_page({ page: number })}
            </Button>
          ))}
        </div>
      )}
      {url && (
        <iframe
          key={page}
          className="h-[48dvh] w-full rounded-lg border md:h-[50dvh]"
          title={title}
          src={url + '#page=' + page + '&view=FitH'}
          referrerPolicy="no-referrer"
        />
      )}
      <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-start gap-3">
        <svg
          viewBox="0 0 100 130"
          aria-label={m.context_engine_pdf_map()}
          className="bg-background w-full rounded border"
        >
          {visible.map(({ ordinal, index, regions }) => {
            const label = m.context_engine_pdf_back({
              page,
              chunk: ordinal + 1,
              line: regions[0]!.firstLine,
            })
            return (
              <path
                key={index}
                d={regions
                  .map(
                    ({ box: [x, y, r, b] }) =>
                      `M${x * 100} ${y * 130} H${r * 100} V${b * 130} H${x * 100} Z`,
                  )
                  .join(' ')}
                role="button"
                aria-label={label}
                tabIndex={0}
                className={
                  selected === index
                    ? 'cursor-pointer fill-blue-500/60 stroke-blue-600'
                    : 'fill-primary/15 stroke-primary/50 cursor-pointer hover:fill-blue-500/60 focus:fill-blue-500/60'
                }
                strokeWidth={0.65}
                onClick={() => {
                  setSelected(index)
                  back(index)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelected(index)
                    back(index)
                  }
                }}
              >
                <title>{label}</title>
              </path>
            )
          })}
        </svg>
        <div className="grid gap-2">
          <h4 className="font-medium">{m.context_engine_pdf_map()}</h4>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {m.context_engine_pdf_map_help()}
          </p>
          <div className="flex flex-wrap gap-1">
            {visible.map(({ ordinal, index }) => (
              <Button
                key={index}
                size="xs"
                variant={selected === index ? 'default' : 'outline'}
                onClick={() => {
                  setSelected(index)
                  back(index)
                }}
              >
                {m.context_engine_inspect_chunk({ number: ordinal + 1 })}
              </Button>
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
