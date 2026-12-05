import { useSearch } from '@/context/search-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAppHotkeys, useFormatForAria, useFormatForDisplay } from '@tanstack/react-hotkeys'
import { SearchIcon } from 'lucide-react'

import { Button } from './ui/button'
import { DropdownMenuItem } from './ui/dropdown-menu'

export function Search({
  className = '',
  placeholder,
  menuItem = false,
  ...props
}: React.ComponentProps<'button'> & { placeholder?: string; menuItem?: boolean }) {
  const { setOpen } = useSearch()
  const hotkeys = useAppHotkeys()
  const formatForAria = useFormatForAria()
  const formatForDisplay = useFormatForDisplay()
  if (menuItem) {
    return (
      <DropdownMenuItem onClick={() => setOpen(true)}>
        <SearchIcon aria-hidden="true" />
        {placeholder ?? m.search_placeholder()}
      </DropdownMenuItem>
    )
  }

  const label = placeholder ?? m.search_label()
  const toggleHotkey = hotkeys['command-menu.toggle'].hotkey
  const shortcut = toggleHotkey ? formatForDisplay(toggleHotkey) : ''
  const ariaKeyShortcuts = [
    formatForAria(toggleHotkey),
    formatForAria(hotkeys['command-menu.open'].hotkey),
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <Button
      title={label}
      aria-label={label}
      {...props}
      type="button"
      variant="outline"
      aria-keyshortcuts={ariaKeyShortcuts || undefined}
      onClick={() => setOpen(true)}
      className={cn(
        'text-muted-foreground bg-muted/25 hover:bg-accent h-8 w-full flex-1 justify-between gap-2 rounded-md px-2.5 text-sm font-normal shadow-none sm:w-40 sm:flex-none md:flex-none lg:w-52 xl:w-64',
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{placeholder ?? `${m.search_placeholder()}…`}</span>
      </span>
      {shortcut && (
        <kbd
          aria-hidden="true"
          className="bg-muted text-muted-foreground pointer-events-none hidden h-5 shrink-0 items-center gap-0.5 rounded border px-1.5 font-mono text-xs font-medium select-none sm:flex"
        >
          {shortcut.startsWith('⌘ ') ? (
            <>
              <span className="font-sans text-sm leading-none">⌘</span>
              {shortcut.slice(2)}
            </>
          ) : (
            shortcut
          )}
        </kbd>
      )}
    </Button>
  )
}
