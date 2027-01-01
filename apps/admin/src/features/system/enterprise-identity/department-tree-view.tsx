import { Input } from '@/components/ui/input'
import { useFocusedRangeExtractor } from '@/hooks/use-focused-range-extractor'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Building2, Check, ChevronRight, Network, Search } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'

import { visibleDepartments, type DepartmentRow } from './department-tree'

export function DepartmentTree({
  items,
  mapped,
  value,
  onSelect,
}: {
  items: DepartmentRow[]
  mapped: ReadonlyMap<string, string>
  value: string
  onSelect: (id: string) => void
}) {
  // 虚拟器引用固定，滚动时必须重新读取其内部可见范围。
  'use no memo'
  const [search, setSearch] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const scrollRef = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const query = search.trim().toLowerCase()
  // TanStack Virtual 依赖 getItemKey 引用判断是否重算整份测量表，滚动和选中时保持行与键稳定。
  const rows = useMemo(() => visibleDepartments(items, collapsed, query), [items, collapsed, query])
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: useCallback((index) => rows[index]!.item.externalId, [rows]),
    estimateSize: () => 36,
    gap: 2,
    overscan: 5,
    rangeExtractor: useFocusedRangeExtractor(focused),
  })
  const virtualRows = virtualizer.getVirtualItems()
  const selected = virtualRows.find((row) => row.key === value)
  const tabIndex = focused ?? selected?.index ?? virtualRows[0]?.index
  const pending = useRef<number | null>(null)
  // 先让虚拟器挂载目标行，再转移焦点，避免跨屏移动时焦点落到页面上。
  useLayoutEffect(() => {
    if (pending.current === null) {
      return
    }
    const target = scrollRef.current?.querySelector<HTMLButtonElement>(
      `[data-index="${pending.current}"] button`,
    )
    if (target) {
      pending.current = null
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'nearest' })
    }
  })
  function toggle(id: string) {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) {
        next.add(id)
      }
      return next
    })
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const { item, group } = rows[index]!
    const branch = group && !query
    let next = index
    switch (event.key) {
      case 'ArrowDown':
        next++
        break
      case 'ArrowUp':
        next--
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = rows.length - 1
        break
      case 'ArrowRight':
        if (branch) {
          if (collapsed.has(item.externalId)) {
            toggle(item.externalId)
          } else {
            next++
          }
        }
        break
      case 'ArrowLeft':
        if (branch && !collapsed.has(item.externalId)) {
          toggle(item.externalId)
        } else if (!query && item.parentId) {
          next = rows.findIndex((row) => row.item.externalId === item.parentId)
        }
        break
      default:
        return
    }
    event.preventDefault()
    if (next !== index && rows[next]) {
      pending.current = next
      setFocused(next)
      virtualizer.scrollToIndex(next, { align: 'auto' })
    }
  }
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="flex items-center gap-2 font-medium">
        <Network className="size-4" />
        {m.enterprise_identity_org()}
      </h3>
      <div className="relative">
        <Search className="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2" />
        <Input
          className="ps-8"
          type="search"
          placeholder={m.enterprise_identity_find_department()}
          aria-label={m.enterprise_identity_find_department()}
          value={search}
          onChange={(event) => {
            scrollRef.current?.scrollTo({ top: 0 })
            setSearch(event.target.value)
          }}
        />
      </div>
      <div
        ref={scrollRef}
        className="max-h-60 min-w-0 overflow-auto overscroll-contain @3xl/content:max-h-[32rem]"
      >
        <ul
          role="tree"
          aria-label={m.enterprise_identity_org()}
          className="relative"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualRows.map(({ index, key, start }) => {
            const {
              item: { externalId, name },
              depth,
              group,
              position,
              siblings,
            } = rows[index]!
            const active = value === externalId
            const expanded = group && !query ? !collapsed.has(externalId) : undefined
            const level = query ? 0 : Math.min(depth, 6)
            const linked = !!mapped.get(externalId)
            return (
              <li
                key={key}
                role="none"
                ref={virtualizer.measureElement}
                data-index={index}
                className="absolute inset-x-0 top-0 flex min-w-0"
                style={{ transform: `translateY(${start}px)`, paddingInlineStart: level * 20 }}
              >
                {Array.from({ length: level }, (_, i) => (
                  <span
                    key={i}
                    aria-hidden
                    className="border-sidebar-border pointer-events-none absolute -top-px -bottom-px border-s"
                    style={{ insetInlineStart: 14 + i * 20 }}
                  />
                ))}
                <button
                  type="button"
                  role="treeitem"
                  aria-level={query ? 1 : depth + 1}
                  aria-posinset={query ? index + 1 : position}
                  aria-setsize={query ? rows.length : siblings}
                  aria-selected={active}
                  aria-expanded={expanded}
                  aria-label={[name, externalId, linked && m.enterprise_identity_mapped()]
                    .filter(Boolean)
                    .join(' ')}
                  title={name ? name + ' · ' + externalId : externalId}
                  tabIndex={index === tabIndex ? 0 : -1}
                  onFocus={() => setFocused(index)}
                  onBlur={() => setFocused(null)}
                  onKeyDown={(event) => navigate(event, index)}
                  onClick={(event) => {
                    if (
                      expanded !== undefined &&
                      event.target instanceof Element &&
                      event.target.closest('[data-toggle]')
                    ) {
                      toggle(externalId)
                    } else {
                      onSelect(externalId)
                    }
                  }}
                  className={cn(
                    'text-sidebar-foreground/85 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-sidebar-ring flex min-h-9 min-w-0 flex-1 items-center gap-1 rounded-lg pe-2 text-start text-[0.8125rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset pointer-coarse:min-h-11',
                    active &&
                      'bg-sidebar-active/75 text-sidebar-active-foreground hover:bg-sidebar-active/75 hover:text-sidebar-active-foreground font-semibold',
                  )}
                >
                  {expanded !== undefined ? (
                    <span
                      data-toggle=""
                      role="img"
                      aria-label={m.enterprise_identity_toggle({ name: name || externalId })}
                      className="hover:bg-sidebar-accent grid size-7 shrink-0 place-items-center rounded-md pointer-coarse:h-10"
                    >
                      <ChevronRight
                        className={cn(
                          'size-4 motion-safe:transition-transform',
                          expanded && 'rotate-90',
                        )}
                      />
                    </span>
                  ) : (
                    <Building2 className="text-muted-foreground mx-1.5 size-4 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 wrap-anywhere">{name || externalId}</span>
                  {name && (
                    <span className="text-muted-foreground max-w-[32%] truncate text-xs font-normal tabular-nums">
                      {externalId}
                    </span>
                  )}
                  {linked && <Check className="text-sidebar-primary ms-1 size-4 shrink-0" />}
                </button>
              </li>
            )
          })}
        </ul>
        {!rows.length && (
          <p className="text-muted-foreground p-2 text-sm" role="status">
            {m.enterprise_identity_no_departments()}
          </p>
        )}
      </div>
    </section>
  )
}
