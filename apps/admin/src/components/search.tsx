import { useSearch } from '@/context/search-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { SearchIcon } from 'lucide-react'

import { Button } from './ui/button'

export function Search({
  className = '',
  placeholder = m.search_placeholder(),
  ...props
}: React.ComponentProps<'button'> & { placeholder?: string }) {
  const { setOpen } = useSearch()
  return (
    <Button
      {...props}
      type="button"
      variant="outline"
      aria-keyshortcuts="Meta+K Control+K"
      onClick={() => setOpen(true)}
      className={cn(
        'text-muted-foreground bg-muted/25 hover:bg-accent h-8 w-full flex-1 justify-between gap-2 rounded-md px-2.5 text-sm font-normal shadow-none sm:w-40 sm:flex-none md:flex-none lg:w-52 xl:w-64',
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{placeholder}</span>
      </span>
      <kbd className="bg-muted text-muted-foreground pointer-events-none hidden h-5 shrink-0 items-center gap-1 rounded border px-1.5 font-mono text-[10px] font-medium select-none sm:flex">
        <span className="text-xs">⌘</span>K
      </kbd>
    </Button>
  )
}
