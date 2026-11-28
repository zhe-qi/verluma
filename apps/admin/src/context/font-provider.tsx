import { fonts } from '@/config/fonts'
import { getStoredValue, setStoredValue, removeStoredValue } from '@/lib/storage'
import { createContext, useEffect, useState } from 'react'

type Font = (typeof fonts)[number]

const FONT_STORAGE_KEY = 'font'

type FontContextType = {
  font: Font
  setFont: (font: Font) => void
  resetFont: () => void
}

const FontContext = createContext<FontContextType | null>(null)

export function FontProvider({ children }: { children: React.ReactNode }) {
  const [font, _setFont] = useState<Font>(() => {
    const savedFont = getStoredValue(FONT_STORAGE_KEY)
    return fonts.includes(savedFont as Font) ? (savedFont as Font) : fonts[0]
  })

  useEffect(() => {
    const applyFont = (font: string) => {
      const root = document.documentElement
      root.classList.forEach((cls) => {
        if (cls.startsWith('font-')) {
          root.classList.remove(cls)
        }
      })
      root.classList.add(`font-${font}`)
    }

    applyFont(font)
  }, [font])

  const setFont = (font: Font) => {
    setStoredValue(FONT_STORAGE_KEY, font)
    _setFont(font)
  }

  const resetFont = () => {
    removeStoredValue(FONT_STORAGE_KEY)
    _setFont(fonts[0])
  }

  return <FontContext value={{ font, setFont, resetFont }}>{children}</FontContext>
}
