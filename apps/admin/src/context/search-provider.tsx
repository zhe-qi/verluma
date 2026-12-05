import { CommandMenu } from '@/components/command-menu'
import { useAppHotkeys, useHotkey } from '@tanstack/react-hotkeys'
import { type LucideIcon } from 'lucide-react'
import { createContext, useContext, useState } from 'react'

export interface PageCommandGroup {
  readonly label: string
  readonly commands: readonly {
    readonly id: string
    readonly label: string
    readonly icon: LucideIcon
    readonly shortcut?: string
    readonly keywords?: readonly string[]
    readonly run: () => void
  }[]
}

type SearchContextType = {
  open: boolean
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  setPageCommands: React.Dispatch<React.SetStateAction<PageCommandGroup | null>>
}

const SearchContext = createContext<SearchContextType | null>(null)

type SearchProviderProps = {
  children: React.ReactNode
}

export function SearchProvider({ children }: SearchProviderProps) {
  const [open, setOpen] = useState(false)
  const [pageCommands, setPageCommands] = useState<PageCommandGroup | null>(null)

  const hotkeys = useAppHotkeys()

  function handleShortcut(event: KeyboardEvent, nextOpen: boolean) {
    if (event.defaultPrevented || event.repeat) {
      return
    }
    if (
      !open &&
      document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')
    ) {
      return
    }
    event.preventDefault()
    setOpen(nextOpen)
  }

  useHotkey(hotkeys['command-menu.toggle'], (event) => handleShortcut(event, !open))
  useHotkey(hotkeys['command-menu.open'], (event) => handleShortcut(event, true))

  return (
    <SearchContext value={{ open, setOpen, setPageCommands }}>
      {children}
      <CommandMenu pageCommands={pageCommands} />
    </SearchContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useSearch = () => {
  const searchContext = useContext(SearchContext)

  if (!searchContext) {
    throw new Error('useSearch has to be used within SearchProvider')
  }

  return searchContext
}
