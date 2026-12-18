import {
  isLayoutMode,
  isSurfaceTheme,
  type LayoutMode,
  type SurfaceTheme,
} from '@/components/layout/layout-capabilities'
import { getStoredValue, setStoredValue } from '@/lib/storage'
import {
  DEFAULT_PIN_TABLE_ACTIONS,
  DEFAULT_TABLE_DENSITY,
  tableDensitySchema,
  type TableDensity,
} from '@/lib/table-display'
import { createContext, useContext, useState } from 'react'

export type { LayoutMode, SurfaceTheme }

export type Collapsible = 'offcanvas' | 'icon' | 'none'

export type NavExpandMode = 'accordion' | 'multiple'

export type TableScrollMode = 'page' | 'card'

type TableActionButtonType = 'icon' | 'text'

type TableActionSeparator = 'shadow' | 'border'

type TabBarBackground = 'tinted' | 'divider'

type BrandStyle = 'card' | 'flat'

export type TabBarStyle = 'fused' | 'classic'

export type SettingsModalStyle = 'frosted' | 'shadcn'

export type SidebarVariant = 'inset' | 'sidebar' | 'floating'

export interface ContentPadding {
  readonly horizontal: number
  readonly vertical: number
}

// 布局偏好存储键（localStorage，与 sidebar.tsx 共用同一持久化方案）
const LAYOUT_MODE_STORAGE_KEY = 'layout_mode'
const LAYOUT_LAST_NON_FULL_MODE_STORAGE_KEY = 'layout_last_non_full_mode'
const LAYOUT_COLLAPSIBLE_STORAGE_KEY = 'layout_collapsible'
const LAYOUT_VARIANT_STORAGE_KEY = 'layout_variant'
const LAYOUT_CONTENT_PADDING_STORAGE_KEY = 'layout_content_padding'
const LAYOUT_NAV_MODE_STORAGE_KEY = 'layout_nav_mode'
const LAYOUT_TABLE_SCROLL_STORAGE_KEY = 'layout_table_scroll'
const LAYOUT_TABLE_DENSITY_STORAGE_KEY = 'layout_table_density'
const LAYOUT_TABLE_PIN_ACTIONS_STORAGE_KEY = 'layout_table_pin_actions'
const LAYOUT_TABLE_ACTION_SEPARATOR_STORAGE_KEY = 'layout_table_action_separator'
const LAYOUT_TABLE_ACTION_BUTTON_TYPE_STORAGE_KEY = 'layout_table_action_button_type'
const LAYOUT_TABLE_AI_STORAGE_KEY = 'layout_table_ai'
const LAYOUT_TAB_BAR_BACKGROUND_STORAGE_KEY = 'layout_tab_bar_background'
const LAYOUT_BRAND_STYLE_STORAGE_KEY = 'layout_brand_style'
const LAYOUT_TAB_BAR_STYLE_STORAGE_KEY = 'layout_tab_bar_style'
const LAYOUT_SETTINGS_MODAL_STYLE_STORAGE_KEY = 'layout_settings_modal_style'
const LAYOUT_SIDEBAR_THEME_STORAGE_KEY = 'layout_sidebar_theme'
const LAYOUT_HEADER_THEME_STORAGE_KEY = 'layout_header_theme'
const LAYOUT_MIXED_SIDEBAR_FIXED_STORAGE_KEY = 'layout_mixed_sidebar_fixed'

// Default values
const DEFAULT_LAYOUT_MODE: Exclude<LayoutMode, 'full-content'> = 'sidebar-nav'
const DEFAULT_VARIANT: SidebarVariant = 'inset'
const DEFAULT_COLLAPSIBLE: Collapsible = 'icon'
const DEFAULT_NAV_MODE: NavExpandMode = 'multiple'
const DEFAULT_TABLE_SCROLL_MODE: TableScrollMode = 'card'
const DEFAULT_TABLE_ACTION_BUTTON_TYPE: TableActionButtonType = 'icon'
const DEFAULT_TABLE_ACTION_SEPARATOR: TableActionSeparator = 'shadow'
const DEFAULT_TAB_BAR_BACKGROUND: TabBarBackground = 'tinted'
const DEFAULT_BRAND_STYLE: BrandStyle = 'card'
const DEFAULT_TAB_BAR_STYLE: TabBarStyle = 'fused'
const DEFAULT_SETTINGS_MODAL_STYLE: SettingsModalStyle = 'shadcn'
const DEFAULT_SIDEBAR_THEME: SurfaceTheme = 'light'
const DEFAULT_HEADER_THEME: SurfaceTheme = 'light'
const DEFAULT_MIXED_SIDEBAR_FIXED = true
const DEFAULT_CONTENT_PADDING: ContentPadding = { horizontal: 18, vertical: 18 }
const MIN_CONTENT_PADDING = 0
const MAX_CONTENT_PADDING = 64

function clampContentPadding(value: number): number {
  return Math.min(MAX_CONTENT_PADDING, Math.max(MIN_CONTENT_PADDING, Math.round(value)))
}

function resolveContentPadding(value: string | undefined): ContentPadding {
  if (value === undefined || value.trim() === '') {
    return DEFAULT_CONTENT_PADDING
  }
  const [horizontal, vertical] = value.split(',').map(Number)
  if (!Number.isFinite(horizontal) || !Number.isFinite(vertical)) {
    return DEFAULT_CONTENT_PADDING
  }
  return {
    horizontal: clampContentPadding(horizontal),
    vertical: clampContentPadding(vertical),
  }
}

function normalizeContentPadding(value: ContentPadding): ContentPadding {
  return {
    horizontal: clampContentPadding(value.horizontal),
    vertical: clampContentPadding(value.vertical),
  }
}

type LayoutContextType = {
  resetLayout: () => void

  defaultLayoutMode: LayoutMode
  layoutMode: LayoutMode
  setLayoutMode: (mode: LayoutMode) => void
  exitFullContent: () => void

  defaultSidebarTheme: SurfaceTheme
  sidebarTheme: SurfaceTheme
  setSidebarTheme: (theme: SurfaceTheme) => void

  defaultHeaderTheme: SurfaceTheme
  headerTheme: SurfaceTheme
  setHeaderTheme: (theme: SurfaceTheme) => void

  mixedSidebarFixed: boolean
  setMixedSidebarFixed: (fixed: boolean) => void

  defaultCollapsible: Collapsible
  collapsible: Collapsible
  setCollapsible: (collapsible: Collapsible) => void

  defaultVariant: SidebarVariant
  variant: SidebarVariant
  setVariant: (variant: SidebarVariant) => void

  defaultContentPadding: ContentPadding
  contentPadding: ContentPadding
  setContentPadding: (contentPadding: ContentPadding) => void

  defaultNavMode: NavExpandMode
  navMode: NavExpandMode
  setNavMode: (navMode: NavExpandMode) => void

  defaultTableScrollMode: TableScrollMode
  tableScrollMode: TableScrollMode
  setTableScrollMode: (tableScrollMode: TableScrollMode) => void

  tableDensity: TableDensity
  setTableDensity: (density: TableDensity) => void

  pinTableActions: boolean
  setPinTableActions: (pin: boolean) => void

  tableActionSeparator: TableActionSeparator
  setTableActionSeparator: (separator: TableActionSeparator) => void

  tableActionButtonType: TableActionButtonType
  setTableActionButtonType: (type: TableActionButtonType) => void

  showTableAi: boolean
  setShowTableAi: (show: boolean) => void

  tabBarBackground: TabBarBackground
  setTabBarBackground: (value: TabBarBackground) => void

  defaultBrandStyle: BrandStyle
  brandStyle: BrandStyle
  setBrandStyle: (brandStyle: BrandStyle) => void

  defaultTabBarStyle: TabBarStyle
  tabBarStyle: TabBarStyle
  setTabBarStyle: (tabBarStyle: TabBarStyle) => void

  defaultSettingsModalStyle: SettingsModalStyle
  settingsModalStyle: SettingsModalStyle
  setSettingsModalStyle: (settingsModalStyle: SettingsModalStyle) => void
}

const LayoutContext = createContext<LayoutContextType | null>(null)

type LayoutProviderProps = {
  children: React.ReactNode
}

export function LayoutProvider({ children }: LayoutProviderProps) {
  const [lastNonFullMode, _setLastNonFullMode] = useState<Exclude<LayoutMode, 'full-content'>>(
    () => {
      const saved = getStoredValue(LAYOUT_LAST_NON_FULL_MODE_STORAGE_KEY)
      return isLayoutMode(saved) && saved !== 'full-content' ? saved : DEFAULT_LAYOUT_MODE
    },
  )

  const [layoutMode, _setLayoutMode] = useState<LayoutMode>(() => {
    const saved = getStoredValue(LAYOUT_MODE_STORAGE_KEY)
    if (saved === 'full-content') {
      return lastNonFullMode
    }
    return isLayoutMode(saved) ? saved : DEFAULT_LAYOUT_MODE
  })

  const [sidebarTheme, _setSidebarTheme] = useState<SurfaceTheme>(() => {
    const saved = getStoredValue(LAYOUT_SIDEBAR_THEME_STORAGE_KEY)
    return isSurfaceTheme(saved) ? saved : DEFAULT_SIDEBAR_THEME
  })

  const [headerTheme, _setHeaderTheme] = useState<SurfaceTheme>(() => {
    const saved = getStoredValue(LAYOUT_HEADER_THEME_STORAGE_KEY)
    return isSurfaceTheme(saved) ? saved : DEFAULT_HEADER_THEME
  })

  const [mixedSidebarFixed, _setMixedSidebarFixed] = useState<boolean>(() => {
    const saved = getStoredValue(LAYOUT_MIXED_SIDEBAR_FIXED_STORAGE_KEY)
    if (saved === 'false') {
      return false
    }
    if (saved === 'true') {
      return true
    }
    return DEFAULT_MIXED_SIDEBAR_FIXED
  })

  const [collapsible, _setCollapsible] = useState<Collapsible>(() => {
    const saved = getStoredValue(LAYOUT_COLLAPSIBLE_STORAGE_KEY)
    return saved === 'offcanvas' || saved === 'icon' || saved === 'none'
      ? saved
      : DEFAULT_COLLAPSIBLE
  })

  const [variant, _setVariant] = useState<SidebarVariant>(() => {
    const saved = getStoredValue(LAYOUT_VARIANT_STORAGE_KEY)
    return saved === 'inset' || saved === 'sidebar' || saved === 'floating'
      ? saved
      : DEFAULT_VARIANT
  })

  const [navMode, _setNavMode] = useState<NavExpandMode>(() => {
    const saved = getStoredValue(LAYOUT_NAV_MODE_STORAGE_KEY)
    return saved === 'accordion' || saved === 'multiple' ? saved : DEFAULT_NAV_MODE
  })

  const [contentPadding, _setContentPadding] = useState<ContentPadding>(() =>
    resolveContentPadding(getStoredValue(LAYOUT_CONTENT_PADDING_STORAGE_KEY)),
  )

  const [tableScrollMode, _setTableScrollMode] = useState<TableScrollMode>(() => {
    const saved = getStoredValue(LAYOUT_TABLE_SCROLL_STORAGE_KEY)
    return saved === 'card' || saved === 'page' ? saved : DEFAULT_TABLE_SCROLL_MODE
  })

  const [tableDensity, _setTableDensity] = useState(() => {
    const saved = tableDensitySchema.safeParse(getStoredValue(LAYOUT_TABLE_DENSITY_STORAGE_KEY))
    return saved.data ?? DEFAULT_TABLE_DENSITY
  })

  const [pinTableActions, _setPinTableActions] = useState(() => {
    const saved = getStoredValue(LAYOUT_TABLE_PIN_ACTIONS_STORAGE_KEY)
    return saved === 'true' || saved === 'false' ? saved === 'true' : DEFAULT_PIN_TABLE_ACTIONS
  })

  const [tableActionSeparator, _setTableActionSeparator] = useState<TableActionSeparator>(() => {
    const saved = getStoredValue(LAYOUT_TABLE_ACTION_SEPARATOR_STORAGE_KEY)
    return saved === 'border' || saved === 'shadow' ? saved : DEFAULT_TABLE_ACTION_SEPARATOR
  })

  const [tableActionButtonType, _setTableActionButtonType] = useState(() => {
    const saved = getStoredValue(LAYOUT_TABLE_ACTION_BUTTON_TYPE_STORAGE_KEY)
    return saved === 'icon' || saved === 'text' ? saved : DEFAULT_TABLE_ACTION_BUTTON_TYPE
  })

  const [showTableAi, _setShowTableAi] = useState(
    () => getStoredValue(LAYOUT_TABLE_AI_STORAGE_KEY) === 'true',
  )

  const [tabBarBackground, setBackground] = useState<TabBarBackground>(() =>
    getStoredValue(LAYOUT_TAB_BAR_BACKGROUND_STORAGE_KEY) === 'divider'
      ? 'divider'
      : DEFAULT_TAB_BAR_BACKGROUND,
  )

  const [brandStyle, _setBrandStyle] = useState<BrandStyle>(() => {
    const saved = getStoredValue(LAYOUT_BRAND_STYLE_STORAGE_KEY)
    return saved === 'card' || saved === 'flat' ? saved : DEFAULT_BRAND_STYLE
  })

  const [tabBarStyle, _setTabBarStyle] = useState<TabBarStyle>(() => {
    const saved = getStoredValue(LAYOUT_TAB_BAR_STYLE_STORAGE_KEY)
    return saved === 'fused' || saved === 'classic' ? saved : DEFAULT_TAB_BAR_STYLE
  })

  const [settingsModalStyle, _setSettingsModalStyle] = useState<SettingsModalStyle>(() => {
    const saved = getStoredValue(LAYOUT_SETTINGS_MODAL_STYLE_STORAGE_KEY)
    return saved === 'frosted' || saved === 'shadcn' ? saved : DEFAULT_SETTINGS_MODAL_STYLE
  })

  const setLayoutMode = (nextMode: LayoutMode) => {
    if (nextMode !== 'full-content') {
      _setLastNonFullMode(nextMode)
      setStoredValue(LAYOUT_LAST_NON_FULL_MODE_STORAGE_KEY, nextMode)
    } else if (layoutMode !== 'full-content') {
      _setLastNonFullMode(layoutMode)
      setStoredValue(LAYOUT_LAST_NON_FULL_MODE_STORAGE_KEY, layoutMode)
    }
    _setLayoutMode(nextMode)
    setStoredValue(LAYOUT_MODE_STORAGE_KEY, nextMode)
  }

  const exitFullContent = () => {
    setLayoutMode(lastNonFullMode)
  }

  const setSidebarTheme = (nextTheme: SurfaceTheme) => {
    _setSidebarTheme(nextTheme)
    setStoredValue(LAYOUT_SIDEBAR_THEME_STORAGE_KEY, nextTheme)
  }

  const setHeaderTheme = (nextTheme: SurfaceTheme) => {
    _setHeaderTheme(nextTheme)
    setStoredValue(LAYOUT_HEADER_THEME_STORAGE_KEY, nextTheme)
  }

  const setMixedSidebarFixed = (fixed: boolean) => {
    _setMixedSidebarFixed(fixed)
    setStoredValue(LAYOUT_MIXED_SIDEBAR_FIXED_STORAGE_KEY, String(fixed))
  }

  const setCollapsible = (newCollapsible: Collapsible) => {
    _setCollapsible(newCollapsible)
    setStoredValue(LAYOUT_COLLAPSIBLE_STORAGE_KEY, newCollapsible)
  }

  const setVariant = (newVariant: SidebarVariant) => {
    _setVariant(newVariant)
    setStoredValue(LAYOUT_VARIANT_STORAGE_KEY, newVariant)
  }

  const setNavMode = (newNavMode: NavExpandMode) => {
    _setNavMode(newNavMode)
    setStoredValue(LAYOUT_NAV_MODE_STORAGE_KEY, newNavMode)
  }

  const setContentPadding = (newContentPadding: ContentPadding) => {
    const normalized = normalizeContentPadding(newContentPadding)
    _setContentPadding(normalized)
    setStoredValue(
      LAYOUT_CONTENT_PADDING_STORAGE_KEY,
      `${normalized.horizontal},${normalized.vertical}`,
    )
  }

  const setTableScrollMode = (newTableScrollMode: TableScrollMode) => {
    _setTableScrollMode(newTableScrollMode)
    setStoredValue(LAYOUT_TABLE_SCROLL_STORAGE_KEY, newTableScrollMode)
  }

  const setTableDensity = (density: TableDensity) => {
    _setTableDensity(density)
    setStoredValue(LAYOUT_TABLE_DENSITY_STORAGE_KEY, density)
  }

  const setPinTableActions = (pin: boolean) => {
    _setPinTableActions(pin)
    setStoredValue(LAYOUT_TABLE_PIN_ACTIONS_STORAGE_KEY, String(pin))
  }

  const setTableActionSeparator = (separator: TableActionSeparator) => {
    _setTableActionSeparator(separator)
    setStoredValue(LAYOUT_TABLE_ACTION_SEPARATOR_STORAGE_KEY, separator)
  }

  const setTableActionButtonType = (type: TableActionButtonType) => {
    _setTableActionButtonType(type)
    setStoredValue(LAYOUT_TABLE_ACTION_BUTTON_TYPE_STORAGE_KEY, type)
  }

  const setShowTableAi = (show: boolean) => {
    _setShowTableAi(show)
    setStoredValue(LAYOUT_TABLE_AI_STORAGE_KEY, String(show))
  }

  const setTabBarBackground = (value: TabBarBackground) => {
    setBackground(value)
    setStoredValue(LAYOUT_TAB_BAR_BACKGROUND_STORAGE_KEY, value)
  }

  const setBrandStyle = (newBrandStyle: BrandStyle) => {
    _setBrandStyle(newBrandStyle)
    setStoredValue(LAYOUT_BRAND_STYLE_STORAGE_KEY, newBrandStyle)
  }

  const setTabBarStyle = (newTabBarStyle: TabBarStyle) => {
    _setTabBarStyle(newTabBarStyle)
    setStoredValue(LAYOUT_TAB_BAR_STYLE_STORAGE_KEY, newTabBarStyle)
  }

  const setSettingsModalStyle = (newSettingsModalStyle: SettingsModalStyle) => {
    _setSettingsModalStyle(newSettingsModalStyle)
    setStoredValue(LAYOUT_SETTINGS_MODAL_STYLE_STORAGE_KEY, newSettingsModalStyle)
  }

  const resetLayout = () => {
    setLayoutMode(DEFAULT_LAYOUT_MODE)
    setSidebarTheme(DEFAULT_SIDEBAR_THEME)
    setHeaderTheme(DEFAULT_HEADER_THEME)
    setMixedSidebarFixed(DEFAULT_MIXED_SIDEBAR_FIXED)
    setCollapsible(DEFAULT_COLLAPSIBLE)
    setVariant(DEFAULT_VARIANT)
    setNavMode(DEFAULT_NAV_MODE)
    setContentPadding(DEFAULT_CONTENT_PADDING)
    setTableScrollMode(DEFAULT_TABLE_SCROLL_MODE)
    setTableDensity(DEFAULT_TABLE_DENSITY)
    setPinTableActions(DEFAULT_PIN_TABLE_ACTIONS)
    setTableActionSeparator(DEFAULT_TABLE_ACTION_SEPARATOR)
    setTableActionButtonType(DEFAULT_TABLE_ACTION_BUTTON_TYPE)
    setShowTableAi(false)
    setTabBarBackground(DEFAULT_TAB_BAR_BACKGROUND)
    setBrandStyle(DEFAULT_BRAND_STYLE)
    setTabBarStyle(DEFAULT_TAB_BAR_STYLE)
    setSettingsModalStyle(DEFAULT_SETTINGS_MODAL_STYLE)
  }

  const contextValue: LayoutContextType = {
    resetLayout,
    defaultLayoutMode: DEFAULT_LAYOUT_MODE,
    layoutMode,
    setLayoutMode,
    exitFullContent,
    defaultSidebarTheme: DEFAULT_SIDEBAR_THEME,
    sidebarTheme,
    setSidebarTheme,
    defaultHeaderTheme: DEFAULT_HEADER_THEME,
    headerTheme,
    setHeaderTheme,
    mixedSidebarFixed,
    setMixedSidebarFixed,
    defaultCollapsible: DEFAULT_COLLAPSIBLE,
    collapsible,
    setCollapsible,
    defaultVariant: DEFAULT_VARIANT,
    variant,
    setVariant,
    defaultContentPadding: DEFAULT_CONTENT_PADDING,
    contentPadding,
    setContentPadding,
    defaultNavMode: DEFAULT_NAV_MODE,
    navMode,
    setNavMode,
    defaultTableScrollMode: DEFAULT_TABLE_SCROLL_MODE,
    tableScrollMode,
    setTableScrollMode,
    tableDensity,
    setTableDensity,
    pinTableActions,
    setPinTableActions,
    tableActionSeparator,
    setTableActionSeparator,
    tableActionButtonType,
    setTableActionButtonType,
    showTableAi,
    setShowTableAi,
    tabBarBackground,
    setTabBarBackground,
    defaultBrandStyle: DEFAULT_BRAND_STYLE,
    brandStyle,
    setBrandStyle,
    defaultTabBarStyle: DEFAULT_TAB_BAR_STYLE,
    tabBarStyle,
    setTabBarStyle,
    defaultSettingsModalStyle: DEFAULT_SETTINGS_MODAL_STYLE,
    settingsModalStyle,
    setSettingsModalStyle,
  }

  return <LayoutContext value={contextValue}>{children}</LayoutContext>
}

// Define the hook for the provider
// eslint-disable-next-line react-refresh/only-export-components
export function useLayout() {
  const context = useContext(LayoutContext)
  if (!context) {
    throw new Error('useLayout must be used within a LayoutProvider')
  }
  return context
}

// eslint-disable-next-line react-refresh/only-export-components
export function useTableActionSeparator() {
  return useContext(LayoutContext)?.tableActionSeparator ?? DEFAULT_TABLE_ACTION_SEPARATOR
}
