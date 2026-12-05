import { CommandMenu } from '@/components/command-menu'
import { type LucideIcon } from 'lucide-react'
import { createContext, useContext, useEffect, useState } from 'react'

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

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.shiftKey ||
        (key !== 'k' && key !== 'f') ||
        (!event.metaKey && !event.ctrlKey)
      ) {
        return
      }
      if (
        !open &&
        document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')
      ) {
        return
      }
      event.preventDefault()
      setOpen(key === 'f' || !open)
    }
    // 命令列表也处理 Ctrl+K，先在捕获阶段识别全局开关。
    document.addEventListener('keydown', down, true)
    return () => document.removeEventListener('keydown', down, true)
  }, [open])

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
