import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { BookOpenText, ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useEffectEvent, useState } from 'react'

import {
  ContextEvidenceSchema,
  ContextReaderCatalogSchema,
  type ContextEvidence,
  type ContextReaderCatalog,
} from '@verluma/contract'

type Item = ContextReaderCatalog['items'][number]

function categoryName(category: Item['category']) {
  switch (category) {
    case '文本':
      return m.context_engine_reader_text()
    case '文档':
      return m.context_engine_assess_source_document()
    case '表格':
      return m.context_engine_source_table()
    case '图片':
      return m.context_engine_source_figure()
    case '演示文稿':
      return m.context_engine_reader_slides()
  }
}

function Opening({ item, onInvalid }: { item: Item; onInvalid: () => void }) {
  const { ref, revision } = item
  const [source, setSource] = useState<ContextEvidence>()
  const invalidate = useEffectEvent(onInvalid)
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    async function read() {
      try {
        const response = await orpcClient.contextEngine.readEvidence({ ref }, { signal })
        signal.throwIfAborted()
        const data = ContextEvidenceSchema.safeParse(response).data
        if (data?.source !== 'document' || data.ref !== ref || data.revision !== revision) {
          invalidate()
          return
        }
        setSource(data)
      } catch (error) {
        if (!controller.signal.aborted) {
          invalidate()
          if (!signal.aborted) {
            applyServerError(error)
          }
        }
      }
    }
    void read()
    return () => controller.abort()
  }, [ref, revision])
  if (!source) {
    return <p role="status">{m.common_loading()}</p>
  }
  return (
    <div className="bg-muted/50 my-1 space-y-2 rounded-lg p-3 text-sm wrap-anywhere">
      <p className="text-muted-foreground text-xs">
        {m.context_engine_reader_fragment()} ·{' '}
        {source.locations.map((part) => part.label).join(' / ')}
      </p>
      {(source.reviewRequired || source.precision !== 'exact') && (
        <p role="status">{m.context_engine_source_review()}</p>
      )}
      <blockquote
        tabIndex={0}
        className="max-h-56 overflow-auto overscroll-contain leading-relaxed whitespace-pre-wrap"
      >
        {source.text}
      </blockquote>
    </div>
  )
}

function ReaderPage({ pages, navigate }: { pages: string[]; navigate: (pages: string[]) => void }) {
  const cursor = pages.at(-1)!
  const [result, setResult] = useState<ContextReaderCatalog | null>()
  const [expanded, setExpanded] = useState<string>()
  const invalid = result === null
  useEffect(() => {
    if (invalid) {
      return
    }
    const controller = new AbortController()
    let timer: number | undefined
    let previous: string | undefined
    async function refresh() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      try {
        const response = await orpcClient.contextEngine.readerCatalog({ cursor }, { signal })
        signal.throwIfAborted()
        const page = ContextReaderCatalogSchema.safeParse(response).data
        // 同一凭据的页内容不能改变。任意条目失效时同时撤下目录和展开的原文。
        if (
          !page?.items.length ||
          page.cursor !== cursor ||
          page.nextCursor === cursor ||
          (previous && JSON.stringify(page) !== previous)
        ) {
          setResult(null)
          return
        }
        if (!previous) {
          previous = JSON.stringify(page)
          setResult(page)
        }
        timer = window.setTimeout(() => void refresh(), 5000)
      } catch {
        if (!controller.signal.aborted) {
          setResult(null)
        }
      }
    }
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [cursor, invalid])

  if (!result) {
    return (
      <p role="status">{invalid ? m.context_engine_reader_unavailable() : m.common_loading()}</p>
    )
  }
  const { items, nextCursor } = result
  const groups = Map.groupBy(items, (item) => item.category)
  return (
    <section aria-label={m.context_engine_library_title()} className="my-2 min-w-0 space-y-3">
      {Array.from(groups, ([category, rows]) => (
        <div key={category} className="space-y-1">
          <h4 className="text-muted-foreground px-2 text-xs font-medium">
            {categoryName(category)}
          </h4>
          {rows.map((item) => {
            const open = expanded === item.ref
            return (
              <div key={item.ref}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-auto w-full justify-start gap-2 py-2 text-start whitespace-normal"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? undefined : item.ref)}
                >
                  <BookOpenText className="text-muted-foreground" />
                  <bdi className="min-w-0 wrap-anywhere">{item.title}</bdi>
                  <span className="text-muted-foreground ms-auto shrink-0 text-xs">
                    {open ? m.context_engine_reader_collapse() : m.context_engine_reader_preview()}
                  </span>
                </Button>
                {open && <Opening item={item} onInvalid={() => setResult(null)} />}
              </div>
            )
          })}
        </div>
      ))}
      {(pages.length > 1 || nextCursor) && (
        <div className="flex flex-wrap items-center justify-between gap-1 border-t pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pages.length === 1}
            onClick={() => navigate(pages.slice(0, -1))}
          >
            <ChevronLeft />
            {m.context_engine_library_previous()}
          </Button>
          <span role="status" className="text-muted-foreground text-xs tabular-nums">
            {m.context_engine_library_page({ page: pages.length })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!nextCursor}
            onClick={() => nextCursor && navigate([...pages, nextCursor])}
          >
            {m.context_engine_library_next()}
            <ChevronRight />
          </Button>
        </div>
      )}
    </section>
  )
}

// 只保留经过的游标。换页、换账号或页面隐藏都卸载原页，取消在途请求和唯一的复核定时器。
export function ReaderCatalog({ cursor }: { cursor: string }) {
  const user = useAuthStore((state) => state.auth.user?.id)
  const [pages, setPages] = useState([cursor])
  const [visibility, setVisibility] = useState(() => ({ hidden: document.hidden, epoch: 0 }))
  useEffect(() => {
    // 同一批事件中快速切走又返回时也必须重新核验。
    const hide = () => setVisibility(({ epoch }) => ({ hidden: true, epoch: epoch + 1 }))
    const update = () => {
      if (document.hidden) {
        hide()
      } else {
        setVisibility(({ epoch }) => ({ hidden: false, epoch }))
      }
    }
    document.addEventListener('visibilitychange', update)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', update)
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', update)
    }
  }, [])
  return (
    <Can permission="context:read">
      {!visibility.hidden && (
        <ReaderPage
          key={JSON.stringify([user, pages.at(-1), visibility.epoch])}
          pages={pages}
          navigate={setPages}
        />
      )}
    </Can>
  )
}
