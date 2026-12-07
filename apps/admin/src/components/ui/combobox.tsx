import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { useState } from 'react'

export interface ComboboxOption {
  readonly value: string
  readonly label: string
  /** 选项副标题（如层级路径、账号/部门），仅用于辨识重名，不参与输入回显。 */
  readonly description?: string
}

interface ComboboxProps {
  readonly value: string
  readonly onValueChange: (value: string) => void
  readonly options: readonly ComboboxOption[]
  readonly placeholder?: string
  readonly emptyMessage?: string
  readonly className?: string
  readonly popupClassName?: string
  readonly size?: 'sm' | 'default' | 'lg'
  readonly disabled?: boolean
  readonly id?: string
  /** 展开为可输入搜索的组合框（输入即筛选）；默认保持原生 Select 般的触发器外观。 */
  readonly searchable?: boolean
  /**
   * 搜索词变化回调。传入时启用服务端搜索：关闭内建过滤，
   * 由调用方根据该查询异步返回新 `options`。
   */
  readonly onSearchChange?: (query: string) => void
  /** 异步搜索进行中时展示的占位提示。 */
  readonly loading?: boolean
  /** 选中值暂不在当前 `options` 中（如服务端仅返回一页结果）时用于回显的标签。 */
  readonly fallbackLabel?: string
  readonly onOpenChange?: (open: boolean) => void
  readonly 'aria-label'?: string
  readonly 'aria-describedby'?: string
  readonly 'aria-invalid'?: boolean
}

/**
 * 统一下拉选择器：收起态保持原生 Select 的紧凑外观，展开后在弹层内列出选项。
 * `searchable` 打开输入搜索；配合 `onSearchChange` 可切换为服务端搜索。
 */
export function Combobox({
  value,
  onValueChange,
  options,
  placeholder = m.ui_select_placeholder(),
  emptyMessage = m.ui_select_empty(),
  className,
  popupClassName,
  size = 'default',
  disabled = false,
  id,
  searchable = false,
  onSearchChange,
  loading = false,
  fallbackLabel,
  onOpenChange,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: ComboboxProps) {
  // 搜索期间保留输入草稿，避免选项刷新时用已选标签覆盖正在编辑的文字。
  const [searchQuery, setSearchQuery] = useState<string | null>(null)
  const selectedOption = options.find((option) => option.value === value) ?? null
  // 服务端搜索只返回一页结果时，选中项可能不在其中；用 fallbackLabel 维持回显。
  const resolvedOption =
    selectedOption ?? (value && fallbackLabel ? { value, label: fallbackLabel } : null)

  const emptyText = loading ? m.ui_select_searching() : emptyMessage

  return (
    <ComboboxPrimitive.Root
      items={[...options]}
      value={resolvedOption}
      inputValue={searchable ? (searchQuery ?? resolvedOption?.label ?? '') : undefined}
      onValueChange={(nextValue, details) => {
        if (nextValue === null) {
          // 清空搜索词时保留已选项，由用户显式选择新选项。
          details.cancel()
          return
        }
        onValueChange(nextValue.value)
      }}
      onInputValueChange={(query, details) => {
        if (!searchable || details.reason !== 'input-change') {
          return
        }
        setSearchQuery(query)
        onSearchChange?.(query)
      }}
      onOpenChange={(open) => {
        onOpenChange?.(open)
        if (open || searchQuery === null) {
          return
        }
        setSearchQuery(null)
        if (searchQuery !== '') {
          onSearchChange?.('')
        }
      }}
      // 固定选项下拉始终显示完整列表，避免内部输入值过滤选项。
      filter={!searchable || onSearchChange ? null : undefined}
      itemToStringLabel={(option) => option.label}
      isItemEqualToValue={(option, selected) => option.value === selected.value}
      disabled={disabled}
    >
      {searchable ? (
        <ComboboxPrimitive.InputGroup
          data-size={size}
          className={cn(
            'flex w-full items-center gap-1.5 rounded-lg border border-input bg-transparent ps-2.5 pe-1.5 text-sm transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=lg]:h-9 dark:bg-input/30 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20',
            disabled && 'cursor-not-allowed opacity-50',
            className,
          )}
        >
          <ComboboxPrimitive.Input
            id={id}
            aria-label={ariaLabel}
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid}
            disabled={disabled}
            placeholder={placeholder}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent py-1 text-sm outline-none disabled:cursor-not-allowed"
          />
          <ComboboxPrimitive.Trigger
            type="button"
            className="text-muted-foreground hover:bg-accent focus-visible:ring-ring/50 shrink-0 rounded-md p-1 transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
          >
            <ChevronDownIcon className="size-4" />
          </ComboboxPrimitive.Trigger>
        </ComboboxPrimitive.InputGroup>
      ) : (
        <ComboboxPrimitive.Trigger
          id={id}
          type="button"
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          data-size={size}
          className={cn(
            'flex w-fit items-center justify-between gap-1.5 rounded-lg border border-input bg-transparent py-2 pe-2 ps-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=lg]:h-9 data-[size=sm]:rounded-[min(var(--radius-md),10px)] aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
            className,
          )}
        >
          {selectedOption ? (
            <span className="line-clamp-1 flex-1 text-start">{selectedOption.label}</span>
          ) : (
            <span className="text-muted-foreground line-clamp-1 flex-1 text-start">
              {placeholder}
            </span>
          )}
          <ComboboxPrimitive.Icon className="text-muted-foreground pointer-events-none">
            <ChevronDownIcon className="size-4" />
          </ComboboxPrimitive.Icon>
        </ComboboxPrimitive.Trigger>
      )}

      <ComboboxPrimitive.Portal>
        <ComboboxPrimitive.Positioner sideOffset={4} align="start" className="isolate z-50">
          <ComboboxPrimitive.Popup
            className={cn(
              'relative isolate z-50 w-(--anchor-width) min-w-56 origin-(--transform-origin) overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
              popupClassName,
            )}
          >
            <ComboboxPrimitive.Empty>
              <div className="text-muted-foreground px-3 py-6 text-center text-sm">{emptyText}</div>
            </ComboboxPrimitive.Empty>

            <ComboboxPrimitive.List className="max-h-64 overflow-y-auto overscroll-contain p-1">
              {(option: ComboboxOption) => (
                <ComboboxPrimitive.Item
                  key={option.value}
                  value={option}
                  className="data-highlighted:bg-accent data-highlighted:text-accent-foreground relative flex w-full cursor-default items-center gap-1.5 rounded-md py-1.5 ps-2 pe-8 text-sm outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50"
                >
                  {option.description ? (
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="line-clamp-1">{option.label}</span>
                      <span className="text-muted-foreground line-clamp-1 text-xs">
                        {option.description}
                      </span>
                    </span>
                  ) : (
                    <span className="line-clamp-1 flex-1">{option.label}</span>
                  )}
                  <ComboboxPrimitive.ItemIndicator className="absolute end-2 flex size-4 items-center justify-center">
                    <CheckIcon className="size-4" />
                  </ComboboxPrimitive.ItemIndicator>
                </ComboboxPrimitive.Item>
              )}
            </ComboboxPrimitive.List>
          </ComboboxPrimitive.Popup>
        </ComboboxPrimitive.Positioner>
      </ComboboxPrimitive.Portal>
    </ComboboxPrimitive.Root>
  )
}
