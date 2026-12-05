import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Search, X } from 'lucide-react'

interface TableSearchInputProps {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly placeholder?: string
  readonly className?: string
}

/**
 * 列表页统一搜索框：内嵌放大镜图标，有值时显示一键清空按钮，宽度随容器自适应。
 */
export function TableSearchInput({
  value,
  onChange,
  placeholder = m.table_search_placeholder(),
  className,
}: TableSearchInputProps) {
  return (
    <div data-slot="table-search" className={cn('relative w-full sm:w-72', className)}>
      <Search className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="ps-9 pe-8"
      />
      {value ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground hover:text-foreground absolute end-1 top-1/2 -translate-y-1/2"
          aria-label={m.search_clear()}
          onClick={() => onChange('')}
        >
          <X />
        </Button>
      ) : null}
    </div>
  )
}
