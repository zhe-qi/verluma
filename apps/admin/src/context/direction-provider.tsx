import { getStoredValue, setStoredValue, removeStoredValue } from '@/lib/storage'
import { DirectionProvider as BaseDirectionProvider } from '@base-ui/react/direction-provider'
import { createContext, useEffect, useState } from 'react'

type Direction = 'ltr' | 'rtl'

const DEFAULT_DIRECTION = 'ltr'
const DIRECTION_STORAGE_KEY = 'dir'

type DirectionContextType = {
  defaultDir: Direction
  dir: Direction
  setDir: (dir: Direction) => void
  resetDir: () => void
}

const DirectionContext = createContext<DirectionContextType | null>(null)

export function DirectionProvider({ children }: { children: React.ReactNode }) {
  const [dir, _setDir] = useState<Direction>(() => {
    const saved = getStoredValue(DIRECTION_STORAGE_KEY)
    return saved === 'ltr' || saved === 'rtl' ? saved : DEFAULT_DIRECTION
  })

  useEffect(() => {
    const htmlElement = document.documentElement
    htmlElement.setAttribute('dir', dir)
  }, [dir])

  const setDir = (dir: Direction) => {
    _setDir(dir)
    setStoredValue(DIRECTION_STORAGE_KEY, dir)
  }

  const resetDir = () => {
    _setDir(DEFAULT_DIRECTION)
    removeStoredValue(DIRECTION_STORAGE_KEY)
  }

  return (
    <DirectionContext
      value={{
        defaultDir: DEFAULT_DIRECTION,
        dir,
        setDir,
        resetDir,
      }}
    >
      <BaseDirectionProvider direction={dir}>{children}</BaseDirectionProvider>
    </DirectionContext>
  )
}
