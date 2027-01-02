import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { Check, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'

interface Choice {
  id: string
  name: string
}

// 目录按文档分页。只在用户展开时读取当前批次，不缓存文档或扫描整库。
function Choices({ value, select }: { value: string; select: (choice: Choice) => void }) {
  const [query, setQuery] = useState('')
  const [pages, setPages] = useState<string[]>([])
  const [result, setResult] = useState<{ options: Choice[]; next?: string } | null>()
  const [keyword] = useDebouncedValue(query.trim(), { wait: 250 })
  const waiting = keyword !== query.trim()
  useEffect(() => {
    if (waiting) {
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const page = await orpcClient.contextEngine.catalog(
          { limit: 50, keyword: keyword || undefined, after: pages.at(-1) },
          { signal },
        )
        if (signal.aborted) {
          return
        }
        const options = new Map<string, Choice>()
        for (const { collectionId: id, collectionName: name } of page.rows) {
          if (name && name.toLowerCase().includes(keyword.toLowerCase())) {
            options.set(id, { id, name })
          }
        }
        setResult({ options: [...options.values()], next: page.next })
      } catch (error) {
        if (!signal.aborted) {
          applyServerError(error)
          setResult(null)
        }
      }
    }
    void load()
    return () => controller.abort()
  }, [pages, keyword, waiting])
  function navigate(next: string[]) {
    setResult(undefined)
    setPages(next)
  }
  const next = result?.next
  return (
    <>
      <Input
        type="search"
        autoComplete="off"
        maxLength={200}
        aria-label={m.context_engine_collection_search()}
        placeholder={m.context_engine_collection_search()}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          navigate([])
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
          }
        }}
      />
      <div className="max-h-52 min-h-8 overflow-y-auto overscroll-contain">
        {result === null ? (
          <Button type="button" variant="outline" onClick={() => navigate([...pages])}>
            {m.common_retry()}
          </Button>
        ) : !result?.options.length ? (
          <p role="status" className="text-muted-foreground px-2 py-1 text-sm">
            {result ? m.context_engine_collection_none() : m.common_loading()}
          </p>
        ) : (
          result.options.map(({ id, name }) => (
            <Button
              type="button"
              key={id}
              variant="ghost"
              className="w-full justify-start"
              title={name}
              onClick={() => select({ id, name })}
            >
              <span className="truncate">{name}</span>
              {result.options.some((other) => other.id !== id && other.name === name) && (
                <span className="text-muted-foreground text-xs">{id.slice(-8)}</span>
              )}
              {id === value && <Check className="ms-auto" />}
            </Button>
          ))
        )}
      </div>
      {(pages.length > 0 || next) && (
        <div className="flex items-center justify-between border-t pt-2">
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            disabled={!pages.length}
            aria-label={m.context_engine_library_previous()}
            onClick={() => navigate(pages.slice(0, -1))}
          >
            <ChevronLeft />
          </Button>
          {m.context_engine_library_page({ page: pages.length + 1 })}
          <Button
            type="button"
            size="icon-sm"
            variant="outline"
            disabled={!next}
            aria-label={m.context_engine_library_next()}
            onClick={() => next && navigate([...pages, next])}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
    </>
  )
}

export function CollectionPicker({
  value,
  onChange,
  disabled,
  label,
  filter = false,
}: {
  value: string
  onChange: (id: string, name: string) => void
  disabled?: boolean
  label?: string
  filter?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            className="w-full min-w-0 shrink justify-between"
          />
        }
        disabled={disabled}
        aria-label={m.context_engine_library_collection()}
      >
        <span className="truncate">
          {value
            ? label || m.context_engine_collection_selected()
            : filter
              ? m.context_engine_library_all()
              : m.context_engine_collection_pick()}
        </span>
        <ChevronDown aria-hidden className="text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-hidden={!open}
        aria-label={m.context_engine_collection_pick()}
        className="max-h-(--available-height) max-w-[calc(100vw-2rem)] overflow-auto"
      >
        {open && (
          <Choices
            value={value}
            select={(item) => {
              setOpen(false)
              onChange(item.id, item.name)
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
