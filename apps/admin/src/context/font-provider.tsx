import { fonts } from '@/config/fonts'
import { getStoredValue } from '@/lib/storage'
import { useEffect } from 'react'

export function FontProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    const saved = getStoredValue('font')
    const font = fonts.find((name) => name === saved) ?? fonts[0]
    const { classList } = document.documentElement
    for (const name of Array.from(classList)) {
      if (name.startsWith('font-')) {
        classList.remove(name)
      }
    }
    classList.add(`font-${font}`)
  }, [])

  return children
}
