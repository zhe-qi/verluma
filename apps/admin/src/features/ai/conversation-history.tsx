import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSearchInput } from '@/hooks/use-search-input'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, History, Pencil, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'

const AI_CONVERSATION_LIST = {
  sortBy: 'lastMessageAt',
  sortOrder: 'desc',
  pageSize: 20,
} as const

export function useConversationList(enabled: boolean, keyword = '') {
  return useInfiniteQuery({
    ...orpc.ai.listConversations.infiniteOptions({
      input: (page: number) => ({ ...AI_CONVERSATION_LIST, page, keyword: keyword || undefined }),
      initialPageParam: 1,
      getNextPageParam: ({ pagination }) =>
        pagination.page < pagination.totalPages ? pagination.page + 1 : undefined,
    }),
    enabled,
  })
}

export function ConversationHistory({
  page = false,
  compact = false,
  title,
  activeId,
  busy,
  onSelect,
  onRename,
}: {
  readonly page?: boolean
  readonly compact?: boolean
  readonly title: string
  readonly activeId: string | null
  readonly busy: boolean
  readonly onSelect: (id: string | null) => void
  readonly onRename: (id: string, title: string) => void
}) {
  // 虚拟器实例的引用固定，其内部可见范围会随滚动更新。
  'use no memo'

  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const search = useSearchInput(keyword, setKeyword)
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const query = keyword.trim()
  const history = useConversationList(open, query)
  const pages = history.data?.pages
  const items = useMemo(() => pages?.flatMap((page) => page.items) ?? [], [pages])
  const focusedIndex = items.findIndex(({ id }) => id === focusedId)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollElement,
    getItemKey: useCallback((index) => items[index]?.id ?? index, [items]),
    estimateSize: () => 42,
    gap: 4,
    overscan: 5,
    rangeExtractor: useCallback(
      (range) => {
        const indexes = defaultRangeExtractor(range)
        // 滚动时保留持有键盘焦点的行，避免焦点跳出弹层。
        if (focusedIndex >= 0 && !indexes.includes(focusedIndex)) {
          return [...indexes, focusedIndex].sort((left, right) => left - right)
        }
        return indexes
      },
      [focusedIndex],
    ),
  })
  const invalidate = () => client.invalidateQueries({ queryKey: orpc.ai.listConversations.key() })
  const rename = useMutation({
    ...orpc.ai.renameConversation.mutationOptions(),
    onSuccess: (conversation) => {
      onRename(conversation.id, conversation.title)
      setEditing(null)
      void invalidate()
    },
    onError: (error) => {
      applyServerError(error)
    },
  })
  const remove = useMutation({
    ...orpc.ai.removeConversation.mutationOptions(),
    onSuccess: (_, { id }) => {
      if (activeId === id) {
        onSelect(null)
      }
      client.removeQueries({ queryKey: orpc.ai.getConversation.queryKey({ input: { id } }) })
      void invalidate()
      setDeleting(null)
    },
    onError: (error) => {
      applyServerError(error)
    },
  })

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          aria-label={compact ? m.ai_agent_all() : m.ai_history()}
          title={compact ? m.ai_history() : title}
          render={
            <Button
              variant="ghost"
              className={
                compact
                  ? 'text-muted-foreground h-7 px-2 text-xs'
                  : 'h-8 max-w-full min-w-0 justify-start border-0 ps-1 pe-2 font-semibold'
              }
            />
          }
        >
          {page && <History className="text-muted-foreground shrink-0" />}
          <span className="min-w-0 truncate">
            {compact ? m.ai_agent_all() : page && !activeId ? m.ai_history() : title}
          </span>
          <ChevronDown className="text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] gap-2">
          <Input
            aria-label={m.ai_history_search()}
            placeholder={m.ai_history_search()}
            {...search.inputProps}
            onBlur={search.flush}
            maxLength={100}
          />
          <div
            key={query}
            ref={setScrollElement}
            data-slot="ai-history-scroll"
            className="max-h-[min(50dvh,24rem)] space-y-1 overflow-y-auto"
          >
            {history.isPending && <p className="text-muted-foreground p-2">{m.common_loading()}</p>}
            {history.isError && (
              <Button variant="ghost" onClick={() => void history.refetch()}>
                {m.ai_load_failed()}
              </Button>
            )}
            {history.isSuccess && !items.length && (
              <p className="text-muted-foreground p-2">{m.ai_history_empty()}</p>
            )}
            <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((row) => {
                const item = items[row.index]
                return (
                  <div
                    key={row.key}
                    ref={virtualizer.measureElement}
                    data-index={row.index}
                    className="absolute inset-x-0 top-0"
                    style={{ transform: `translateY(${row.start}px)` }}
                    onFocus={() => setFocusedId(item.id)}
                    onBlur={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) {
                        setFocusedId(null)
                      }
                    }}
                  >
                    {editing?.id === item.id ? (
                      <form
                        className="flex items-center gap-1"
                        onSubmit={(event) => {
                          event.preventDefault()
                          if (editing.title.trim()) {
                            rename.mutate({ id: editing.id, title: editing.title.trim() })
                          }
                        }}
                      >
                        <Input
                          aria-label={m.ai_rename_title()}
                          value={editing.title}
                          maxLength={200}
                          onChange={(event) =>
                            setEditing({ id: item.id, title: event.target.value })
                          }
                        />
                        <Button
                          type="submit"
                          size="xs"
                          disabled={rename.isPending || !editing.title.trim()}
                        >
                          {m.common_confirm()}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setEditing(null)}
                        >
                          {m.common_cancel()}
                        </Button>
                      </form>
                    ) : (
                      <div className="flex min-w-0 items-center gap-1">
                        <Button
                          type="button"
                          variant={activeId === item.id ? 'secondary' : 'ghost'}
                          className="h-auto min-w-0 flex-1 flex-col items-start gap-0 px-2 text-start"
                          disabled={busy && activeId !== item.id}
                          aria-current={activeId === item.id ? 'true' : undefined}
                          onClick={() => {
                            onSelect(item.id)
                            setOpen(false)
                          }}
                        >
                          <span className="max-w-full truncate">{item.title}</span>
                          <span className="text-muted-foreground text-[11px] tabular-nums">
                            {formatDateTime(item.lastMessageAt)}
                          </span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={m.ai_rename()}
                          onClick={() => setEditing({ id: item.id, title: item.title })}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={m.ai_delete()}
                          disabled={busy}
                          onClick={() => setDeleting(item.id)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
          {history.hasNextPage && (
            <Button
              variant="ghost"
              size="sm"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {history.isFetchingNextPage ? m.common_loading() : m.ai_load_more()}
            </Button>
          )}
        </PopoverContent>
      </Popover>
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(visible) => {
          if (!visible && !remove.isPending) {
            setDeleting(null)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m.ai_delete()}</AlertDialogTitle>
            <AlertDialogDescription>{m.ai_delete_description()}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>{m.common_cancel()}</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => {
                if (deleting) {
                  remove.mutate({ id: deleting })
                }
              }}
            >
              {m.common_confirm()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
