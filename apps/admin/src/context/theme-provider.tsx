import { getStoredValue, setStoredValue, removeStoredValue } from '@/lib/storage'
import { buildChartPalette, getContrastForeground, normalizeHexColor } from '@/lib/theme-color'
import { createContext, useContext, useEffect, useState } from 'react'

type Theme = 'dark' | 'light' | 'system'
type ResolvedTheme = Exclude<Theme, 'system'>

const DEFAULT_THEME = 'system'
const THEME_STORAGE_KEY = 'vite-ui-theme'
const THEME_COLOR_STORAGE_KEY = 'verluma-theme-color'

const ACCENT_PROPERTIES = [
  '--primary',
  '--primary-foreground',
  '--ring',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
] as const

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
  themeColorStorageKey?: string
}

type ThemeProviderState = {
  defaultTheme: Theme
  resolvedTheme: ResolvedTheme
  theme: Theme
  setTheme: (theme: Theme) => void
  themeColor: string | null
  setThemeColor: (themeColor: string) => void
  resetThemeColor: () => void
  resetTheme: () => void
}

const ThemeContext = createContext<ThemeProviderState | null>(null)

export function ThemeProvider({
  children,
  defaultTheme = DEFAULT_THEME,
  storageKey = THEME_STORAGE_KEY,
  themeColorStorageKey = THEME_COLOR_STORAGE_KEY,
  ...props
}: ThemeProviderProps) {
  const [theme, _setTheme] = useState<Theme>(() => {
    const saved = getStoredValue(storageKey)
    return saved === 'dark' || saved === 'light' || saved === 'system' ? saved : defaultTheme
  })
  const [themeColor, _setThemeColor] = useState<string | null>(() =>
    normalizeHexColor(getStoredValue(themeColorStorageKey)),
  )

  const resolvedTheme: ResolvedTheme =
    theme === 'system'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light'
      : theme

  useEffect(() => {
    const root = window.document.documentElement
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')

    const applyTheme = (currentResolvedTheme: ResolvedTheme) => {
      root.classList.remove('light', 'dark') // Remove existing theme classes
      root.classList.add(currentResolvedTheme) // Add the new theme class
    }

    const handleChange = () => {
      if (theme === 'system') {
        const systemTheme = mediaQuery.matches ? 'dark' : 'light'
        applyTheme(systemTheme)
      }
    }

    applyTheme(resolvedTheme)

    mediaQuery.addEventListener('change', handleChange)

    return () => mediaQuery.removeEventListener('change', handleChange)
  }, [theme, resolvedTheme])

  // 自定义主题色以内联 CSS 变量作用于 <html>，优先级高于 theme.css 的明暗默认令牌；
  // 未选择时清除内联变量，回落到「黑白」默认色板。图表副色按当前明暗背景由主题色派生。
  useEffect(() => {
    const root = window.document.documentElement
    if (!themeColor) {
      for (const property of ACCENT_PROPERTIES) {
        root.style.removeProperty(property)
      }
      return
    }
    root.style.setProperty('--primary', themeColor)
    root.style.setProperty('--primary-foreground', getContrastForeground(themeColor))
    root.style.setProperty('--ring', themeColor)
    buildChartPalette(themeColor, resolvedTheme).forEach((color, index) => {
      root.style.setProperty(`--chart-${index + 1}`, color)
    })
  }, [themeColor, resolvedTheme])

  const setTheme = (theme: Theme) => {
    setStoredValue(storageKey, theme)
    _setTheme(theme)
  }

  const setThemeColor = (value: string) => {
    const normalized = normalizeHexColor(value)
    if (!normalized) {
      return
    }
    setStoredValue(themeColorStorageKey, normalized)
    _setThemeColor(normalized)
  }

  const resetThemeColor = () => {
    removeStoredValue(themeColorStorageKey)
    _setThemeColor(null)
  }

  const resetTheme = () => {
    removeStoredValue(storageKey)
    removeStoredValue(themeColorStorageKey)
    _setTheme(DEFAULT_THEME)
    _setThemeColor(null)
  }

  const contextValue = {
    defaultTheme,
    resolvedTheme,
    resetTheme,
    resetThemeColor,
    theme,
    setTheme,
    themeColor,
    setThemeColor,
  }

  return (
    <ThemeContext value={contextValue} {...props}>
      {children}
    </ThemeContext>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export const useTheme = () => {
  const context = useContext(ThemeContext)

  if (!context) {
    throw new Error('useTheme 必须在 <ThemeProvider> 内使用')
  }

  return context
}
