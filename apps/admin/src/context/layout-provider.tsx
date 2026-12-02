import { getStoredValue, setStoredValue } from '@/lib/storage'
import { createContext, useContext, useState } from 'react'

export type Collapsible = 'offcanvas' | 'icon' | 'none'

export type NavExpandMode = 'accordion' | 'multiple'

export type TableScrollMode = 'page' | 'card'

export type TabBarStyle = 'fused' | 'classic'

export interface ContentPadding {
  readonly horizontal: number
  readonly vertical: number
}

type Variant = 'inset' | 'sidebar' | 'floating'

// 布局偏好存储键（localStorage，与 sidebar.tsx 共用同一持久化方案）
const LAYOUT_COLLAPSIBLE_STORAGE_KEY = 'layout_collapsible'
const LAYOUT_VARIANT_STORAGE_KEY = 'layout_variant'
const LAYOUT_CONTENT_PADDING_STORAGE_KEY = 'layout_content_padding'
const LAYOUT_NAV_MODE_STORAGE_KEY = 'layout_nav_mode'
const LAYOUT_TABLE_SCROLL_STORAGE_KEY = 'layout_table_scroll'
const LAYOUT_TAB_BAR_STYLE_STORAGE_KEY = 'layout_tab_bar_style'

// Default values
const DEFAULT_VARIANT = 'inset'
const DEFAULT_COLLAPSIBLE = 'icon'
const DEFAULT_NAV_MODE: NavExpandMode = 'multiple'
const DEFAULT_TABLE_SCROLL_MODE: TableScrollMode = 'card'
const DEFAULT_TAB_BAR_STYLE: TabBarStyle = 'fused'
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

  defaultCollapsible: Collapsible
  collapsible: Collapsible
  setCollapsible: (collapsible: Collapsible) => void

  defaultVariant: Variant
  variant: Variant
  setVariant: (variant: Variant) => void

  defaultContentPadding: ContentPadding
  contentPadding: ContentPadding
  setContentPadding: (contentPadding: ContentPadding) => void

  defaultNavMode: NavExpandMode
  navMode: NavExpandMode
  setNavMode: (navMode: NavExpandMode) => void

  defaultTableScrollMode: TableScrollMode
  tableScrollMode: TableScrollMode
  setTableScrollMode: (tableScrollMode: TableScrollMode) => void

  defaultTabBarStyle: TabBarStyle
  tabBarStyle: TabBarStyle
  setTabBarStyle: (tabBarStyle: TabBarStyle) => void
}

const LayoutContext = createContext<LayoutContextType | null>(null)

type LayoutProviderProps = {
  children: React.ReactNode
}

export function LayoutProvider({ children }: LayoutProviderProps) {
  const [collapsible, _setCollapsible] = useState<Collapsible>(() => {
    const saved = getStoredValue(LAYOUT_COLLAPSIBLE_STORAGE_KEY)
    return saved === 'offcanvas' || saved === 'icon' || saved === 'none'
      ? saved
      : DEFAULT_COLLAPSIBLE
  })

  const [variant, _setVariant] = useState<Variant>(() => {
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

  const [tabBarStyle, _setTabBarStyle] = useState<TabBarStyle>(() => {
    const saved = getStoredValue(LAYOUT_TAB_BAR_STYLE_STORAGE_KEY)
    return saved === 'fused' || saved === 'classic' ? saved : DEFAULT_TAB_BAR_STYLE
  })

  const setCollapsible = (newCollapsible: Collapsible) => {
    _setCollapsible(newCollapsible)
    setStoredValue(LAYOUT_COLLAPSIBLE_STORAGE_KEY, newCollapsible)
  }

  const setVariant = (newVariant: Variant) => {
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

  const setTabBarStyle = (newTabBarStyle: TabBarStyle) => {
    _setTabBarStyle(newTabBarStyle)
    setStoredValue(LAYOUT_TAB_BAR_STYLE_STORAGE_KEY, newTabBarStyle)
  }

  const resetLayout = () => {
    setCollapsible(DEFAULT_COLLAPSIBLE)
    setVariant(DEFAULT_VARIANT)
    setNavMode(DEFAULT_NAV_MODE)
    setContentPadding(DEFAULT_CONTENT_PADDING)
    setTableScrollMode(DEFAULT_TABLE_SCROLL_MODE)
    setTabBarStyle(DEFAULT_TAB_BAR_STYLE)
  }

  const contextValue: LayoutContextType = {
    resetLayout,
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
    defaultTabBarStyle: DEFAULT_TAB_BAR_STYLE,
    tabBarStyle,
    setTabBarStyle,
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
