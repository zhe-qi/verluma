import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { LayoutModePicker, type LayoutModeOption } from '@/components/layout/layout-mode-picker'
import { Button } from '@/components/ui/button'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useSidebar,
} from '@/components/ui/sidebar'
import { Switch } from '@/components/ui/switch'
import { useLayout } from '@/context/layout-provider'
import { m } from '@/paraglide/messages.js'
import { useTabsStore } from '@/stores/tabs-store'
import { Maximize, Minimize, RotateCcw } from 'lucide-react'
import { useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'

import { FrostedSegmented, FrostedSlider } from './frosted-controls'

const LAYOUT_MODE_OPTIONS: readonly LayoutModeOption[] = [
  {
    value: 'sidebar-nav',
    label: m.settings_layout_sidebar_nav(),
    description: m.settings_layout_sidebar_nav_desc(),
  },
  {
    value: 'sidebar-mixed-nav',
    label: m.settings_layout_sidebar_mixed_nav(),
    description: m.settings_layout_sidebar_mixed_nav_desc(),
  },
  {
    value: 'header-nav',
    label: m.settings_layout_header_nav(),
    description: m.settings_layout_header_nav_desc(),
  },
  {
    value: 'header-sidebar-nav',
    label: m.settings_layout_header_sidebar_nav(),
    description: m.settings_layout_header_sidebar_nav_desc(),
  },
  {
    value: 'mixed-nav',
    label: m.settings_layout_mixed_nav(),
    description: m.settings_layout_mixed_nav_desc(),
  },
  {
    value: 'header-mixed-nav',
    label: m.settings_layout_header_mixed_nav(),
    description: m.settings_layout_header_mixed_nav_desc(),
  },
]

const LAYOUT_VARIANT_OPTIONS = [
  { value: 'inset', label: m.settings_inset() },
  { value: 'sidebar', label: m.settings_standard() },
  { value: 'floating', label: m.settings_floating() },
] as const

const LAYOUT_COLLAPSIBLE_OPTIONS = [
  { value: 'icon', label: m.settings_collapse_icons() },
  { value: 'offcanvas', label: m.settings_collapse_hidden() },
] as const

const LAYOUT_NAV_MODE_OPTIONS = [
  { value: 'accordion', label: m.settings_accordion() },
  { value: 'multiple', label: m.settings_multi_expand() },
] as const

const TAB_BAR_BACKGROUND_OPTIONS = [
  { value: 'tinted', label: m.settings_tab_bar_background_tinted() },
  { value: 'divider', label: m.settings_tab_bar_background_divider() },
] as const

const TAB_BAR_STYLE_OPTIONS = [
  { value: 'fused', label: m.settings_tab_bar_style_fused() },
  { value: 'classic', label: m.settings_tab_bar_style_classic() },
] as const

function subscribeFullscreen(onChange: () => void) {
  document.addEventListener('fullscreenchange', onChange)
  return () => document.removeEventListener('fullscreenchange', onChange)
}

function getFullscreenState() {
  if (document.fullscreenElement) {
    return 'active'
  }
  return document.fullscreenEnabled ? 'available' : 'unavailable'
}

function SidebarWidthControl({ disabled }: { readonly disabled: boolean }) {
  const { width: sidebarWidth, setWidth: setSidebarWidth } = useSidebar()
  const [draftSidebarWidth, setDraftSidebarWidth] = useState<string | null>(null)
  return (
    <div className="flex w-full items-center gap-3 @lg/settings-panel:w-64">
      <FrostedSlider
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        step={4}
        disabled={disabled}
        value={sidebarWidth}
        ariaLabel={m.settings_sidebar_width()}
        onChange={(nextWidth) => {
          setDraftSidebarWidth(null)
          setSidebarWidth(nextWidth)
        }}
        className="flex-1"
      />
      <div className="flex shrink-0 items-center gap-1">
        <input
          type="number"
          inputMode="numeric"
          min={SIDEBAR_MIN_WIDTH}
          max={SIDEBAR_MAX_WIDTH}
          disabled={disabled}
          value={draftSidebarWidth ?? sidebarWidth}
          aria-label={m.settings_sidebar_width()}
          onChange={(event) => setDraftSidebarWidth(event.currentTarget.value)}
          onBlur={(event) => {
            const nextWidth = event.currentTarget.valueAsNumber
            if (draftSidebarWidth !== null && Number.isFinite(nextWidth)) {
              setSidebarWidth(nextWidth)
            }
            setDraftSidebarWidth(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
          className="lg-input text-foreground h-8 w-16 rounded-lg px-2 text-center text-xs tabular-nums outline-none disabled:opacity-50"
        />
        <span className="text-muted-foreground text-xs">px</span>
      </div>
    </div>
  )
}

export function useLayoutSettings() {
  const {
    layoutMode,
    setLayoutMode,
    variant,
    setVariant,
    collapsible,
    setCollapsible,
    navMode,
    setNavMode,
    contentPadding,
    setContentPadding,
    defaultContentPadding,
    tabBarBackground,
    setTabBarBackground,
    brandStyle,
    setBrandStyle,
    tabBarStyle,
    setTabBarStyle,
  } = useLayout()
  const tabCacheEnabled = useTabsStore((state) => state.cacheEnabled)
  const setTabCacheEnabled = useTabsStore((state) => state.setCacheEnabled)

  const fullscreen = useSyncExternalStore(subscribeFullscreen, getFullscreenState)
  const [changingFullscreen, setChangingFullscreen] = useState(false)

  async function toggleFullscreen() {
    setChangingFullscreen(true)
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
      } else {
        await document.documentElement.requestFullscreen()
      }
    } catch {
      toast.error(m.settings_fullscreen_failed())
    } finally {
      setChangingFullscreen(false)
    }
  }

  const capabilities = getLayoutCapabilities(layoutMode)
  const isPaddingCustom =
    contentPadding.horizontal !== defaultContentPadding.horizontal ||
    contentPadding.vertical !== defaultContentPadding.vertical
  return [
    {
      title: m.settings_web_fullscreen(),
      description:
        fullscreen === 'unavailable'
          ? m.settings_fullscreen_unavailable()
          : m.settings_fullscreen_description(),
      control: (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={fullscreen === 'unavailable' || changingFullscreen}
          onClick={() => {
            void toggleFullscreen()
          }}
        >
          {fullscreen === 'active' ? (
            <Minimize aria-hidden="true" />
          ) : (
            <Maximize aria-hidden="true" />
          )}
          {fullscreen === 'active' ? m.settings_fullscreen_exit() : m.settings_fullscreen_enter()}
        </Button>
      ),
    },
    {
      title: m.settings_layout_mode(),
      description: m.settings_layout_mode_description(),
      keywords: m.settings_layout_mode_keywords(),
      detail: (
        <LayoutModePicker
          value={layoutMode}
          options={LAYOUT_MODE_OPTIONS}
          onChange={setLayoutMode}
          ariaLabel={m.settings_layout_mode()}
        />
      ),
    },
    {
      title: m.settings_sidebar_style(),
      description: capabilities.supportsSidebarVariant
        ? m.settings_sidebar_style_description()
        : m.settings_layout_option_unavailable(),
      keywords: m.settings_sidebar_style_keywords(),
      control: (
        <FrostedSegmented
          value={variant}
          options={LAYOUT_VARIANT_OPTIONS}
          onChange={setVariant}
          ariaLabel={m.settings_sidebar_style()}
          disabled={!capabilities.supportsSidebarVariant}
        />
      ),
    },
    {
      title: m.settings_brand_style(),
      description: m.settings_brand_style_description(),
      keywords: m.settings_brand_style_keywords(),
      control: (
        <FrostedSegmented
          value={brandStyle}
          options={[
            { value: 'card', label: m.settings_brand_style_card() },
            { value: 'flat', label: m.settings_brand_style_flat() },
          ]}
          onChange={setBrandStyle}
          ariaLabel={m.settings_brand_style()}
        />
      ),
    },
    {
      title: m.settings_sidebar_width(),
      description: capabilities.supportsSidebarWidth
        ? m.settings_sidebar_width_description({
            defaultWidth: SIDEBAR_DEFAULT_WIDTH,
            min: SIDEBAR_MIN_WIDTH,
            max: SIDEBAR_MAX_WIDTH,
          })
        : m.settings_layout_option_unavailable(),
      control: <SidebarWidthControl disabled={!capabilities.supportsSidebarWidth} />,
    },
    {
      title: m.settings_tab_bar_style(),
      description: capabilities.hasTabBar
        ? m.settings_tab_bar_style_description()
        : m.settings_layout_option_unavailable(),
      keywords: m.settings_tab_bar_style_keywords(),
      control: (
        <FrostedSegmented
          value={tabBarStyle}
          options={TAB_BAR_STYLE_OPTIONS}
          onChange={setTabBarStyle}
          ariaLabel={m.settings_tab_bar_style()}
          disabled={!capabilities.hasTabBar}
        />
      ),
    },
    {
      title: m.settings_tab_bar_background(),
      description: capabilities.hasTabBar
        ? m.settings_tab_bar_background_description()
        : m.settings_layout_option_unavailable(),
      keywords: m.settings_tab_bar_background_keywords(),
      control: (
        <FrostedSegmented
          value={tabBarBackground}
          options={TAB_BAR_BACKGROUND_OPTIONS}
          onChange={setTabBarBackground}
          ariaLabel={m.settings_tab_bar_background()}
          disabled={!capabilities.hasTabBar}
        />
      ),
    },
    {
      title: m.settings_tab_cache(),
      description: m.settings_tab_cache_description(),
      control: (
        <Switch
          aria-label={m.settings_tab_cache()}
          checked={tabCacheEnabled}
          onCheckedChange={setTabCacheEnabled}
        />
      ),
    },
    {
      title: m.settings_collapse(),
      description: capabilities.supportsSidebarCollapse
        ? m.settings_collapse_description()
        : m.settings_layout_option_unavailable(),
      keywords: m.settings_collapse_keywords(),
      control: (
        <FrostedSegmented
          value={collapsible}
          options={LAYOUT_COLLAPSIBLE_OPTIONS}
          onChange={setCollapsible}
          ariaLabel={m.settings_sidebar_collapse()}
          disabled={!capabilities.supportsSidebarCollapse}
        />
      ),
    },
    {
      title: m.settings_nav_groups(),
      description: capabilities.supportsNavGroupExpand
        ? m.settings_nav_groups_description()
        : m.settings_layout_option_unavailable(),
      keywords: m.settings_nav_groups_keywords(),
      control: (
        <FrostedSegmented
          value={navMode}
          options={LAYOUT_NAV_MODE_OPTIONS}
          onChange={setNavMode}
          ariaLabel={m.settings_nav_groups_aria()}
          disabled={!capabilities.supportsNavGroupExpand}
        />
      ),
    },
    {
      title: m.settings_content_padding(),
      description: m.settings_padding_value({
        horizontal: contentPadding.horizontal,
        vertical: contentPadding.vertical,
      }),
      keywords: m.settings_content_padding_keywords(),
      control: isPaddingCustom ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="lg-pill border-transparent shadow-none"
          onClick={() => setContentPadding(defaultContentPadding)}
        >
          <RotateCcw className="size-3.5" />
          {m.settings_restore_defaults()}
        </Button>
      ) : null,
      detail: (
        <div className="grid gap-3.5 sm:grid-cols-2">
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{m.settings_horizontal_padding()}</span>
              <span className="text-foreground font-medium tabular-nums">
                {contentPadding.horizontal} px
              </span>
            </div>
            <FrostedSlider
              min={0}
              max={64}
              step={2}
              value={contentPadding.horizontal}
              ariaLabel={m.settings_horizontal_padding()}
              onChange={(horizontal) =>
                setContentPadding({
                  horizontal,
                  vertical: contentPadding.vertical,
                })
              }
            />
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{m.settings_vertical_padding()}</span>
              <span className="text-foreground font-medium tabular-nums">
                {contentPadding.vertical} px
              </span>
            </div>
            <FrostedSlider
              min={0}
              max={64}
              step={2}
              value={contentPadding.vertical}
              ariaLabel={m.settings_vertical_padding()}
              onChange={(vertical) =>
                setContentPadding({
                  horizontal: contentPadding.horizontal,
                  vertical,
                })
              }
            />
          </div>
        </div>
      ),
    },
  ]
}
