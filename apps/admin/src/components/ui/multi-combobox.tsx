import type { ComboboxOption } from '@/components/ui/combobox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSearchInput } from '@/hooks/use-search-input'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Combobox } from '@base-ui/react/combobox'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

interface TagOption extends ComboboxOption {
  readonly chipLabel?: string
}

interface TagsProps<T extends TagOption> {
  readonly label: string
  readonly value: readonly T[]
  readonly removeLabel: (item: T) => string
  readonly disabled?: boolean
}

interface InputProps {
  readonly placeholder: string
  readonly id?: string
  readonly 'aria-describedby'?: string
  readonly 'aria-invalid'?: boolean
}

const MAX_VISIBLE_TAGS = 3
const groupStyle =
  'border-input focus-within:border-ring focus-within:ring-ring/50 dark:bg-input/30 flex h-8 min-w-0 items-center gap-1 rounded-lg border px-1.5 text-sm transition-colors focus-within:ring-3 has-aria-invalid:border-destructive'
const inputStyle =
  'placeholder:text-muted-foreground h-5 min-w-14 flex-1 bg-transparent px-1 outline-none disabled:cursor-not-allowed'
const tagStyle =
  'bg-secondary text-secondary-foreground focus-visible:ring-ring inline-flex h-5 min-w-0 max-w-40 items-center gap-0.5 rounded-md ps-2 pe-0.5 text-xs font-medium outline-none focus-visible:ring-2'
const removeStyle =
  'text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded-sm transition-colors disabled:cursor-not-allowed'
const countStyle =
  'bg-secondary text-secondary-foreground inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-xs font-medium tabular-nums'

function SelectedTags<T extends TagOption>({
  label,
  value,
  removeLabel,
  disabled,
  onRemove,
  combobox,
  children,
}: TagsProps<T> & {
  readonly onRemove: (item: T) => void
  readonly combobox?: RefObject<Combobox.Root.Actions | null>
  readonly children: ReactNode
}) {
  const measure = useRef<HTMLDivElement>(null)
  const [limit, setLimit] = useState(1)
  const candidates = value.slice(0, MAX_VISIBLE_TAGS)
  const visible = candidates.slice(0, limit)
  const hidden = value.length - visible.length

  // 在同宽的隐藏行测量前三项，预留搜索光标和计数按钮的位置。缩窄时至少保留一项。
  useLayoutEffect(() => {
    const row = measure.current
    if (!row) {
      return
    }
    const update = () => {
      const [input, more, ...tags] = Array.from(row.children)
      const gap = Number.parseFloat(getComputedStyle(row).columnGap)
      let remaining = row.clientWidth - input.getBoundingClientRect().width
      const moreWidth = more.getBoundingClientRect().width + gap
      let count = 0
      for (const tag of tags) {
        remaining -= tag.getBoundingClientRect().width + gap
        const reserve = count + 1 < value.length ? moreWidth : 0
        if (remaining < reserve) {
          break
        }
        count++
      }
      setLimit(Math.max(1, count))
    }
    const observer = new ResizeObserver(update)
    observer.observe(row)
    for (const child of row.children) {
      observer.observe(child)
    }
    update()
    return () => observer.disconnect()
  }, [value])

  const Chip = combobox ? Combobox.Chip : 'span'
  return (
    <div className="relative flex min-w-0 flex-1 items-center gap-1">
      {value.length > 1 && (
        <div
          ref={measure}
          aria-hidden
          className="pointer-events-none invisible absolute inset-0 flex items-center gap-1 overflow-hidden"
        >
          <span className="w-14 shrink-0" />
          <span className={countStyle}>+{value.length - 1}</span>
          {candidates.map((item) => (
            <span key={item.value} className={cn(tagStyle, 'shrink-0')}>
              <span className="truncate">{item.chipLabel ?? item.label}</span>
              <span className="size-5 shrink-0" />
            </span>
          ))}
        </div>
      )}
      {visible.map((item) => (
        <Chip
          key={item.value}
          title={item.label}
          aria-label={combobox ? item.label : undefined}
          aria-description={combobox ? m.ui_select_chip_keys() : undefined}
          className={tagStyle}
        >
          <span className="truncate">{item.chipLabel ?? item.label}</span>
          {combobox ? (
            <Combobox.ChipRemove aria-label={removeLabel(item)} className={removeStyle}>
              <X className="size-3" />
            </Combobox.ChipRemove>
          ) : (
            <button
              type="button"
              className={removeStyle}
              aria-label={removeLabel(item)}
              onClick={() => onRemove(item)}
            >
              <X className="size-3" />
            </button>
          )}
        </Chip>
      ))}
      {hidden > 0 && (
        <Popover
          onOpenChange={(open) => {
            if (open) {
              combobox?.current?.close()
            }
          }}
        >
          <PopoverTrigger
            type="button"
            aria-label={m.ui_select_more({ count: hidden })}
            className={cn(
              countStyle,
              'hover:bg-foreground/10 focus-visible:ring-ring outline-none focus-visible:ring-2',
            )}
          >
            +{hidden}
          </PopoverTrigger>
          <PopoverContent
            aria-label={label}
            sideOffset={10}
            className="max-h-64 max-w-(--available-width) gap-0.5 overflow-y-auto overscroll-contain p-1"
          >
            {value.map((item) => (
              <div
                key={item.value}
                className="flex items-center gap-2 rounded-md px-2 py-1 text-sm"
              >
                <span className="min-w-0 flex-1 wrap-anywhere">{item.label}</span>
                <button
                  type="button"
                  disabled={disabled}
                  className={removeStyle}
                  aria-label={removeLabel(item)}
                  onClick={() => onRemove(item)}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            ))}
          </PopoverContent>
        </Popover>
      )}
      {children}
    </div>
  )
}

/** 搜索结果由调用方提供。选中的对象独立于候选页，保留跨搜索的标签。 */
export function MultiCombobox<T extends TagOption>({
  label,
  value,
  options,
  onValueChange,
  removeLabel,
  onSearchChange,
  loading,
  disabled,
  emptyMessage,
  ...input
}: TagsProps<T> &
  InputProps & {
    readonly options: readonly T[]
    readonly onValueChange: (next: T[]) => void
    readonly onSearchChange: (query: string) => void
    readonly loading: boolean
    readonly emptyMessage: string
  }) {
  const actions = useRef<Combobox.Root.Actions>(null)
  return (
    <Combobox.Root
      multiple
      actionsRef={actions}
      items={options}
      value={value}
      disabled={disabled}
      isItemEqualToValue={(a, b) => a.value === b.value}
      itemToStringLabel={(item) => item.label}
      itemToStringValue={(item) => item.value}
      filter={null}
      onInputValueChange={onSearchChange}
      onValueChange={(next, details) => {
        // 弹层关闭后再次按 Esc 不能清空已选项。
        if (details.reason === 'escape-key') {
          details.cancel()
        } else {
          onValueChange(next)
        }
      }}
    >
      <Combobox.InputGroup className={cn(groupStyle, disabled && 'opacity-50')}>
        <Combobox.Chips
          aria-label={value.length ? label : undefined}
          className="flex min-w-0 flex-1"
        >
          <SelectedTags
            combobox={actions}
            label={label}
            value={value}
            removeLabel={removeLabel}
            disabled={disabled}
            onRemove={(item) => onValueChange(value.filter((entry) => entry.value !== item.value))}
          >
            <Combobox.Input
              {...input}
              aria-label={label}
              aria-description={
                value.length ? m.ui_select_chip_summary({ count: value.length }) : undefined
              }
              className={inputStyle}
              placeholder={value.length ? '' : input.placeholder}
            />
          </SelectedTags>
        </Combobox.Chips>
        <Combobox.Trigger
          aria-label={label}
          className="text-muted-foreground hover:bg-accent focus-visible:ring-ring/50 flex h-5 w-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2"
        >
          <ChevronDown className="size-4" />
        </Combobox.Trigger>
      </Combobox.InputGroup>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={4} align="start" className="isolate z-50">
          <Combobox.Popup className="bg-background text-foreground ring-foreground/10 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 w-(--anchor-width) origin-(--transform-origin) rounded-lg shadow-md ring-1 duration-100">
            <Combobox.Empty>
              <div className="text-muted-foreground px-3 py-6 text-center text-sm">
                {loading ? m.ui_select_searching() : emptyMessage}
              </div>
            </Combobox.Empty>
            <Combobox.List className="max-h-[min(16rem,var(--available-height))] overflow-y-auto overscroll-contain p-1">
              {(item: T) => (
                <Combobox.Item
                  key={item.value}
                  value={item}
                  className="data-highlighted:bg-accent data-highlighted:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate">{item.label}</span>
                    {item.description && (
                      <span className="text-muted-foreground truncate text-xs">
                        {item.description}
                      </span>
                    )}
                  </span>
                  <Combobox.ItemIndicator>
                    <Check className="size-4" />
                  </Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  )
}

/** 常驻候选列表自行管理勾选、分页与确认，搜索框只负责筛选和移除已选项。 */
export function TagSearchInput<T extends TagOption>({
  label,
  value,
  removeLabel,
  onRemove,
  query,
  onSearchChange,
  ...input
}: Omit<TagsProps<T>, 'disabled'> &
  InputProps & {
    readonly query: string
    readonly onSearchChange: (query: string) => void
    readonly onRemove: (item: T) => void
  }) {
  const { inputProps, clear, flush } = useSearchInput(query, onSearchChange)
  const ref = useRef<HTMLInputElement>(null)
  return (
    <div className={groupStyle} role="group" aria-label={label}>
      <Search aria-hidden className="text-muted-foreground ms-1 size-4 shrink-0" />
      <SelectedTags label={label} value={value} removeLabel={removeLabel} onRemove={onRemove}>
        <input
          {...input}
          {...inputProps}
          ref={ref}
          aria-label={input.placeholder}
          onBlur={flush}
          className={inputStyle}
          placeholder={value.length ? '' : input.placeholder}
        />
      </SelectedTags>
      {inputProps.value && (
        <button
          type="button"
          className={removeStyle}
          aria-label={m.search_clear()}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            clear()
            ref.current?.focus()
          }}
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  )
}
