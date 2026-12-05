import { getStoredValue, setStoredValue, removeStoredValue } from '@/lib/storage'
import {
  buildChartPalette,
  getContrastForeground,
  normalizeHexColor,
  resolveDarkSurfaceAccent,
} from '@/lib/theme-color'
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from 'react'

type Theme = 'dark' | 'light' | 'system'
export type ResolvedTheme = Exclude<Theme, 'system'>
export type ColorVision = 'standard' | 'red-green' | 'blue-yellow' | 'monochrome'
const ENHANCED_FOCUS_KEY = 'verluma-enhanced-focus'
const COLOR_VISION_KEY = 'verluma-color-vision'
const TEXT_SCALE_KEY = 'verluma-text-scale'
const ACCESSIBILITY_MEDIA = [
  ['reduced-motion', '(prefers-reduced-motion: reduce)'],
  ['reduced-transparency', '(prefers-reduced-transparency: reduce)'],
  ['increased-contrast', '(prefers-contrast: more)'],
] as const
type AccessibilityToggle = (typeof ACCESSIBILITY_MEDIA)[number][0]
type TextScale = '100' | '110' | '125'

const DEFAULT_ACCESSIBILITY: Record<AccessibilityToggle, boolean> = {
  'reduced-motion': false,
  'reduced-transparency': false,
  'increased-contrast': false,
}
type LightBackground = 'default' | 'white' | 'mist' | 'warm' | 'custom'
const LIGHT_BACKGROUND_KEY = 'verluma-light-background'
const DEFAULT_LIGHT_BACKGROUND = 'default'
const CUSTOM_LIGHT_BACKGROUND_KEY = 'verluma-custom-light-background'
const DEFAULT_CUSTOM_LIGHT_BACKGROUND = '#fafafa'
export type DarkBackground = 'charcoal' | 'cool' | 'black' | 'custom'
const DARK_BACKGROUND_KEY = 'verluma-dark-background'
const DEFAULT_DARK_BACKGROUND = 'black'
const CUSTOM_BACKGROUND_KEY = 'verluma-custom-dark-background'
const DEFAULT_CUSTOM_BACKGROUND = '#121212'

type ThemeColors = Record<ResolvedTheme, string | null>

const DEFAULT_THEME = 'system'
const THEME_STORAGE_KEY = 'vite-ui-theme'
const THEME_COLOR_STORAGE_KEY = 'verluma-theme-color'
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)'

function subscribeToSystemTheme(onChange: () => void) {
  const mediaQuery = window.matchMedia(SYSTEM_DARK_QUERY)
  mediaQuery.addEventListener('change', onChange)
  return () => mediaQuery.removeEventListener('change', onChange)
}

function getSystemTheme(): ResolvedTheme {
  return window.matchMedia(SYSTEM_DARK_QUERY).matches ? 'dark' : 'light'
}

const CHART_PROPERTIES = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5'] as const

const ACCENT_PROPERTIES = [
  '--primary',
  '--primary-foreground',
  '--ring',
  '--surface-dark-primary',
  ...CHART_PROPERTIES,
] as const

type ThemeProviderProps = {
  children: React.ReactNode
  defaultTheme?: Theme
  storageKey?: string
  themeColorStorageKey?: string
}

type ThemeProviderState = {
  defaultTheme: Theme
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  themeColors: ThemeColors
  setThemeColor: (mode: ResolvedTheme, color: string) => void
  resetThemeColor: (mode: ResolvedTheme) => void
  enhancedFocus: boolean
  setEnhancedFocus: (value: boolean) => void
  colorVision: ColorVision
  setColorVision: (value: ColorVision) => void
  accessibility: Readonly<Record<AccessibilityToggle, boolean>>
  setAccessibilityToggle: (preference: AccessibilityToggle, enabled: boolean) => void
  textScale: TextScale
  setTextScale: (value: TextScale) => void
  lightBackground: LightBackground
  setLightBackground: (value: LightBackground) => void
  customLightBackground: string
  setCustomLightBackground: (color: string) => void
  darkBackground: DarkBackground
  setDarkBackground: (value: DarkBackground) => void
  customDarkBackground: string
  setCustomDarkBackground: (color: string) => void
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
  const [themeColors, setThemeColors] = useState<ThemeColors>(() => {
    const legacyColor = getStoredValue(themeColorStorageKey)
    return {
      light: normalizeHexColor(getStoredValue(`${themeColorStorageKey}-light`) ?? legacyColor),
      dark: normalizeHexColor(getStoredValue(`${themeColorStorageKey}-dark`) ?? legacyColor),
    }
  })
  const [enhancedFocus, updateEnhancedFocus] = useState(
    () => getStoredValue(ENHANCED_FOCUS_KEY) === 'true',
  )
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-enhanced-focus', enhancedFocus)
  }, [enhancedFocus])

  const setEnhancedFocus = (value: boolean) => {
    setStoredValue(ENHANCED_FOCUS_KEY, String(value))
    updateEnhancedFocus(value)
  }

  const [colorVision, selectColorVision] = useState<ColorVision>(() => {
    const saved = getStoredValue(COLOR_VISION_KEY)
    return saved === 'red-green' || saved === 'blue-yellow' || saved === 'monochrome'
      ? saved
      : 'standard'
  })
  const setColorVision = (value: ColorVision) => {
    setStoredValue(COLOR_VISION_KEY, value)
    selectColorVision(value)
  }

  const [accessibility, updateAccessibility] = useState(() => {
    const saved = { ...DEFAULT_ACCESSIBILITY }
    for (const [preference] of ACCESSIBILITY_MEDIA) {
      saved[preference] = getStoredValue(`verluma-${preference}`) === 'true'
    }
    return saved
  })
  useLayoutEffect(() => {
    const root = document.documentElement
    const subscriptions = ACCESSIBILITY_MEDIA.map(([preference, query]) => {
      const media = window.matchMedia(query)
      const sync = () => {
        root.toggleAttribute(`data-${preference}`, accessibility[preference] || media.matches)
      }
      sync()
      media.addEventListener('change', sync)
      return () => media.removeEventListener('change', sync)
    })
    return () => subscriptions.forEach((unsubscribe) => unsubscribe())
  }, [accessibility])
  const setAccessibilityToggle = (preference: AccessibilityToggle, enabled: boolean) => {
    setStoredValue(`verluma-${preference}`, String(enabled))
    updateAccessibility((current) => ({ ...current, [preference]: enabled }))
  }

  const [textScale, selectTextScale] = useState<TextScale>(() => {
    const saved = getStoredValue(TEXT_SCALE_KEY)
    return saved === '110' || saved === '125' ? saved : '100'
  })
  useLayoutEffect(() => {
    document.documentElement.dataset.textScale = textScale
  }, [textScale])
  const setTextScale = (value: TextScale) => {
    setStoredValue(TEXT_SCALE_KEY, value)
    selectTextScale(value)
  }

  const [lightBackground, selectLightBackground] = useState<LightBackground>(() => {
    const saved = getStoredValue(LIGHT_BACKGROUND_KEY)
    return saved === 'white' || saved === 'mist' || saved === 'warm' || saved === 'custom'
      ? saved
      : DEFAULT_LIGHT_BACKGROUND
  })
  const [customLightBackground, updateCustomLightBackground] = useState(
    () =>
      normalizeHexColor(getStoredValue(CUSTOM_LIGHT_BACKGROUND_KEY)) ??
      DEFAULT_CUSTOM_LIGHT_BACKGROUND,
  )
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.lightBackground = lightBackground
    root.style.setProperty('--custom-light-background', customLightBackground)
    const ink = getContrastForeground(customLightBackground)
    root.style.setProperty('--custom-light-ink', ink)
    root.toggleAttribute(
      'data-dark-light-background',
      lightBackground === 'custom' && ink === '#ffffff',
    )
  }, [lightBackground, customLightBackground])

  const setLightBackground = (value: LightBackground) => {
    setStoredValue(LIGHT_BACKGROUND_KEY, value)
    selectLightBackground(value)
  }

  const setCustomLightBackground = (color: string) => {
    const value = normalizeHexColor(color)
    if (value) {
      setStoredValue(CUSTOM_LIGHT_BACKGROUND_KEY, value)
      updateCustomLightBackground(value)
    }
  }

  const [darkBackground, selectDarkBackground] = useState<DarkBackground>(() => {
    const saved = getStoredValue(DARK_BACKGROUND_KEY)
    return saved === 'charcoal' || saved === 'cool' || saved === 'custom'
      ? saved
      : DEFAULT_DARK_BACKGROUND
  })
  const [customDarkBackground, updateCustomDarkBackground] = useState(
    () => normalizeHexColor(getStoredValue(CUSTOM_BACKGROUND_KEY)) ?? DEFAULT_CUSTOM_BACKGROUND,
  )
  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.darkBackground = darkBackground
    root.style.setProperty('--custom-dark-background', customDarkBackground)
    const ink = getContrastForeground(customDarkBackground)
    root.style.setProperty('--custom-dark-ink', ink)
    root.toggleAttribute(
      'data-light-custom-background',
      darkBackground === 'custom' && ink !== '#ffffff',
    )
  }, [darkBackground, customDarkBackground])

  const setDarkBackground = (value: DarkBackground) => {
    setStoredValue(DARK_BACKGROUND_KEY, value)
    selectDarkBackground(value)
  }

  const setCustomDarkBackground = (color: string) => {
    const value = normalizeHexColor(color)
    if (value) {
      setStoredValue(CUSTOM_BACKGROUND_KEY, value)
      updateCustomDarkBackground(value)
    }
  }

  const systemTheme = useSyncExternalStore(subscribeToSystemTheme, getSystemTheme)
  const resolvedTheme = theme === 'system' ? systemTheme : theme
  const themeColor = themeColors[resolvedTheme]

  // 自定义主题色以内联 CSS 变量作用于 <html>，优先级高于 theme.css 的明暗默认令牌；
  // 未选择时清除内联变量，回落到「黑白」默认色板。图表副色按当前明暗背景由主题色派生。
  useLayoutEffect(() => {
    const root = window.document.documentElement
    root.classList.remove('light', 'dark')
    root.classList.add(resolvedTheme)
    if (colorVision === 'standard') {
      delete root.dataset.colorVision
    } else {
      root.dataset.colorVision = colorVision
    }
    if (!themeColor) {
      for (const property of ACCENT_PROPERTIES) {
        root.style.removeProperty(property)
      }
      return
    }
    root.style.setProperty('--primary', themeColor)
    root.style.setProperty('--primary-foreground', getContrastForeground(themeColor))
    root.style.setProperty('--ring', themeColor)
    root.style.setProperty('--surface-dark-primary', resolveDarkSurfaceAccent(themeColor))
    if (colorVision === 'standard') {
      buildChartPalette(themeColor, resolvedTheme).forEach((color, index) => {
        root.style.setProperty(`--chart-${index + 1}`, color)
      })
    } else {
      for (const property of CHART_PROPERTIES) {
        root.style.removeProperty(property)
      }
    }
  }, [themeColor, resolvedTheme, colorVision])

  const setTheme = (theme: Theme) => {
    setStoredValue(storageKey, theme)
    _setTheme(theme)
  }

  const setThemeColor = (mode: ResolvedTheme, value: string) => {
    const normalized = normalizeHexColor(value)
    if (!normalized) {
      return
    }
    setStoredValue(`${themeColorStorageKey}-${mode}`, normalized)
    setThemeColors((colors) => ({ ...colors, [mode]: normalized }))
  }

  const resetThemeColor = (mode: ResolvedTheme) => {
    // 空字符串表示已恢复默认，刷新时无需继承旧版共用颜色。
    setStoredValue(`${themeColorStorageKey}-${mode}`, '')
    setThemeColors((colors) => ({ ...colors, [mode]: null }))
  }

  const resetTheme = () => {
    removeStoredValue(storageKey)
    removeStoredValue(themeColorStorageKey)
    removeStoredValue(`${themeColorStorageKey}-light`)
    removeStoredValue(`${themeColorStorageKey}-dark`)
    removeStoredValue(ENHANCED_FOCUS_KEY)
    updateEnhancedFocus(false)
    removeStoredValue(COLOR_VISION_KEY)
    selectColorVision('standard')
    for (const [preference] of ACCESSIBILITY_MEDIA) {
      removeStoredValue(`verluma-${preference}`)
    }
    updateAccessibility(DEFAULT_ACCESSIBILITY)
    removeStoredValue(TEXT_SCALE_KEY)
    selectTextScale('100')
    removeStoredValue(LIGHT_BACKGROUND_KEY)
    removeStoredValue(CUSTOM_LIGHT_BACKGROUND_KEY)
    selectLightBackground(DEFAULT_LIGHT_BACKGROUND)
    updateCustomLightBackground(DEFAULT_CUSTOM_LIGHT_BACKGROUND)
    removeStoredValue(DARK_BACKGROUND_KEY)
    removeStoredValue(CUSTOM_BACKGROUND_KEY)
    selectDarkBackground(DEFAULT_DARK_BACKGROUND)
    updateCustomDarkBackground(DEFAULT_CUSTOM_BACKGROUND)
    _setTheme(DEFAULT_THEME)
    setThemeColors({ light: null, dark: null })
  }

  const contextValue = {
    defaultTheme,
    enhancedFocus,
    setEnhancedFocus,
    colorVision,
    setColorVision,
    accessibility,
    setAccessibilityToggle,
    textScale,
    setTextScale,
    lightBackground,
    setLightBackground,
    customLightBackground,
    setCustomLightBackground,
    darkBackground,
    setDarkBackground,
    customDarkBackground,
    setCustomDarkBackground,
    resetTheme,
    resetThemeColor,
    theme,
    resolvedTheme,
    setTheme,
    themeColors,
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
