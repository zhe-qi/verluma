import { Combobox } from '@/components/ui/combobox'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'

interface ListFilterOption<TValue extends string> {
  readonly value: TValue
  readonly label: string
}

interface ListFilterSelectProps<TValue extends string> {
  readonly value: TValue | undefined
  readonly onValueChange: (nextValue: TValue | undefined) => void
  readonly options: readonly ListFilterOption<TValue>[]
  readonly allLabel?: string
  readonly className?: string
  /** 传入后启用服务端搜索：由调用方根据搜索词异步返回新 `options`。 */
  readonly searchable?: boolean
  readonly onSearchChange?: (query: string) => void
  readonly loading?: boolean
  /** 选中项暂不在当前 `options` 中时用于回显的标签。 */
  readonly fallbackLabel?: string
  readonly searchPlaceholder?: string
  readonly onOpenChange?: (open: boolean) => void
}

const ALL_VALUE = '__all__'

/**
 * 列表页统一筛选下拉：默认展示「全部 xx」，选中后以浅底色与描边强调当前条件。
 */
export function ListFilterSelect<TValue extends string>({
  value,
  onValueChange,
  options,
  allLabel = m.filter_all(),
  className,
  searchable = false,
  onSearchChange,
  loading = false,
  fallbackLabel,
  searchPlaceholder,
  onOpenChange,
}: ListFilterSelectProps<TValue>) {
  return (
    <Combobox
      size="lg"
      value={value ?? ALL_VALUE}
      onValueChange={(nextValue) => {
        onValueChange(nextValue === ALL_VALUE ? undefined : (nextValue as TValue))
      }}
      options={[{ value: ALL_VALUE, label: allLabel }, ...options]}
      aria-label={allLabel}
      placeholder={searchPlaceholder ?? allLabel}
      className={cn(
        'min-w-32',
        value !== undefined && 'border-foreground/20 bg-muted/40',
        className,
      )}
      searchable={searchable}
      onSearchChange={onSearchChange}
      loading={loading}
      fallbackLabel={fallbackLabel}
      onOpenChange={onOpenChange}
    />
  )
}
