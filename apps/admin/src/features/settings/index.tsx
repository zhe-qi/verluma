import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { LayoutModePicker, type LayoutModeOption } from '@/components/layout/layout-mode-picker'
import { StatusBadge } from '@/components/status-badge'
import { ThemeColorPicker } from '@/components/theme-color-picker'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useSidebar,
} from '@/components/ui/sidebar'
import { installed as aiInstalled } from '@/config/ai.gen'
import { taskCenterPermissions } from '@/config/exports.gen'
import { useLayout } from '@/context/layout-provider'
import { useTheme } from '@/context/theme-provider'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { notificationToastKinds, resetNotificationToasts } from '@/lib/notification-preferences'
import { displayUserName } from '@/lib/preset-labels'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Switch } from '@base-ui/react/switch'
import { useCustomHotkeys, type AppHotkeyId } from '@tanstack/react-hotkeys'
import {
  Copy,
  KeyRound,
  Maximize,
  Minimize,
  Layers,
  Monitor,
  Moon,
  Pencil,
  RotateCcw,
  Smartphone,
  Sparkles,
  Sun,
  UserRound,
} from 'lucide-react'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from 'sonner'

import { ActiveSessionsSettings } from './active-sessions-settings'
import { ChangePasswordDialog } from './change-password-dialog'
import {
  FrostedBackgroundPicker,
  FrostedPreviewCard,
  FrostedSegmented,
  FrostedSlider,
} from './frosted-controls'
import { NotificationPreferenceControl } from './notification-preference-control'
import { PasskeySettings } from './passkey-settings'
import { ProfileDialog } from './profile-dialog'
import { SETTINGS_SECTIONS } from './sections'
import { ShortcutControl, shortcutLabels } from './shortcut-control'
import {
  RegenerateRecoveryCodesDialog,
  TwoFactorDisableDialog,
  TwoFactorEnableDialog,
} from './two-factor-dialogs'
import { useWindowGeometry, type ResizeEdge } from './use-window-geometry'
import { SettingsWorkspace } from './workspace'

const RESIZE_HANDLES: readonly { readonly edge: ResizeEdge; readonly className: string }[] = [
  { edge: 'n', className: 'inset-x-3 top-0 h-1.5 cursor-ns-resize' },
  { edge: 's', className: 'inset-x-3 bottom-0 h-1.5 cursor-ns-resize' },
  { edge: 'w', className: 'inset-y-3 left-0 w-1.5 cursor-ew-resize' },
  { edge: 'e', className: 'inset-y-3 right-0 w-1.5 cursor-ew-resize' },
  { edge: 'nw', className: 'top-0 left-0 size-3.5 cursor-nwse-resize' },
  { edge: 'ne', className: 'top-0 right-0 size-3.5 cursor-nesw-resize' },
  { edge: 'sw', className: 'bottom-0 left-0 size-3.5 cursor-nesw-resize' },
  { edge: 'se', className: 'right-0 bottom-0 size-3.5 cursor-nwse-resize' },
]

const THEME_OPTIONS = [
  { value: 'light', label: m.settings_light(), icon: Sun },
  { value: 'dark', label: m.settings_dark(), icon: Moon },
  { value: 'system', label: m.settings_system_theme(), icon: Monitor },
] as const

const MODAL_STYLE_OPTIONS = [
  { value: 'shadcn', label: m.settings_modal_style_shadcn(), icon: Layers },
  { value: 'frosted', label: m.settings_modal_style_frosted(), icon: Sparkles },
] as const

const TABLE_DENSITY_OPTIONS = [
  { value: 'compact', label: m.list_display_compact() },
  { value: 'standard', label: m.list_display_standard() },
  { value: 'comfortable', label: m.list_display_comfortable() },
] as const

const SURFACE_THEME_OPTIONS = [
  { value: 'light', label: m.settings_surface_light(), icon: Sun },
  { value: 'dark', label: m.settings_surface_dark(), icon: Moon },
] as const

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

function TableScrollPreview({ mode }: { readonly mode: 'page' | 'card' }) {
  return (
    <div
      aria-hidden="true"
      className="bg-muted/70 border-border/60 relative flex h-20 w-full flex-col gap-1.5 overflow-hidden rounded-lg border p-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="bg-foreground/15 h-2 w-14 rounded-full" />
        <span className="bg-primary/50 h-2 w-8 rounded-full" />
      </div>
      {mode === 'card' ? (
        <div className="bg-card/85 border-border/70 flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border">
          <div className="border-border/60 bg-muted/60 flex h-3.5 items-center gap-2 border-b px-2">
            <span className="bg-foreground/30 h-1 w-8 rounded-full" />
            <span className="bg-foreground/20 h-1 w-10 rounded-full" />
          </div>
          <div className="flex flex-1 flex-col justify-evenly px-2 py-1">
            <span className="bg-foreground/12 h-1.5 w-full rounded-full" />
            <span className="bg-foreground/12 h-1.5 w-4/5 rounded-full" />
          </div>
          <div className="border-border/60 flex h-3 items-center justify-end gap-1 border-t px-2">
            <span className="bg-primary/45 h-1 w-5 rounded-full" />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5">
          <div className="bg-card/80 border-border/60 h-3 rounded-sm border" />
          <div className="bg-card/80 border-border/60 h-3 rounded-sm border" />
          <div className="bg-card/60 border-border/40 h-3 rounded-sm border" />
        </div>
      )}
    </div>
  )
}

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

export function SettingsModal() {
  const { resetCustomHotkeys } = useCustomHotkeys()
  const open = useSettingsModalStore((state) => state.open)
  const section = useSettingsModalStore((state) => state.section)
  const history = useSettingsModalStore((state) => state.history)
  const historyIndex = useSettingsModalStore((state) => state.historyIndex)
  const setOpen = useSettingsModalStore((state) => state.setOpen)
  const selectSection = useSettingsModalStore((state) => state.selectSection)
  const goBack = useSettingsModalStore((state) => state.goBack)
  const goForward = useSettingsModalStore((state) => state.goForward)

  const user = useAuthStore((state) => state.auth.user)
  const {
    theme,
    resolvedTheme,
    enhancedFocus,
    setEnhancedFocus,
    colorVision,
    setColorVision,
    accessibility,
    setAccessibilityToggle,
    textScale,
    setTextScale,
    setTheme,
    resetTheme,
    lightBackground,
    setLightBackground,
    customLightBackground,
    setCustomLightBackground,
    darkBackground,
    setDarkBackground,
    customDarkBackground,
    setCustomDarkBackground,
  } = useTheme()
  const { width: sidebarWidth, setWidth: setSidebarWidth } = useSidebar()
  const {
    layoutMode,
    setLayoutMode,
    sidebarTheme,
    setSidebarTheme,
    headerTheme,
    setHeaderTheme,
    variant,
    setVariant,
    collapsible,
    setCollapsible,
    navMode,
    setNavMode,
    contentPadding,
    setContentPadding,
    defaultContentPadding,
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
    brandStyle,
    setBrandStyle,
    tabBarStyle,
    setTabBarStyle,
    settingsModalStyle,
    setSettingsModalStyle,
    resetLayout,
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
  const isGlobalDark = resolvedTheme === 'dark'
  const popupRef = useRef<HTMLDivElement>(null)
  const { rect, interacting, startDrag, startResize, resetGeometry } = useWindowGeometry(
    open,
    popupRef,
  )
  const [peeking, setPeeking] = useState(false)
  const [draftSidebarWidth, setDraftSidebarWidth] = useState<string | null>(null)
  const [profileDialogOpen, setProfileDialogOpen] = useState(false)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const [twoFactorEnableOpen, setTwoFactorEnableOpen] = useState(false)
  const [twoFactorDisableOpen, setTwoFactorDisableOpen] = useState(false)
  const [recoveryCodesOpen, setRecoveryCodesOpen] = useState(false)

  useEffect(() => {
    if (!open) {
      setPeeking(false)
      setDraftSidebarWidth(null)
      setProfileDialogOpen(false)
      setPasswordDialogOpen(false)
      setTwoFactorEnableOpen(false)
      setTwoFactorDisableOpen(false)
      setRecoveryCodesOpen(false)
      return
    }
    const frame = requestAnimationFrame(() => {
      const popup = popupRef.current
      if (popup && !popup.contains(document.activeElement)) {
        popup.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  const dataScopeLabel = user ? DATA_SCOPE_LABELS[user.dataScope] : '—'
  const displayName = user ? displayUserName(user) : m.user_signed_out()
  const initial = displayName.trim().charAt(0).toUpperCase() || null
  const isPaddingCustom =
    contentPadding.horizontal !== defaultContentPadding.horizontal ||
    contentPadding.vertical !== defaultContentPadding.vertical

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setPeeking(false)
      setDraftSidebarWidth(null)
    }
    setOpen(nextOpen)
  }

  function handleResetAll() {
    resetTheme()
    resetLayout()
    setTabCacheEnabled(false)
    setSidebarWidth(undefined)
    resetCustomHotkeys()
    if (user) {
      resetNotificationToasts(user.id)
    }
    toast.success(m.settings_preferences_restored())
  }

  async function handleCopyUserId() {
    if (!user?.id) {
      return
    }
    try {
      await navigator.clipboard.writeText(user.id)
      toast.success(m.settings_copied({ label: m.settings_user_id() }))
    } catch {
      toast.error(m.settings_copy_failed())
    }
  }

  return (
    <>
      <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Backdrop
            data-slot="settings-modal-backdrop"
            data-settings-style={settingsModalStyle}
            data-peeking={peeking ? 'true' : undefined}
            className="lg-backdrop data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 isolate z-50 duration-150"
          />
          <DialogPrimitive.Popup
            ref={popupRef}
            tabIndex={-1}
            data-slot="settings-glass-window"
            data-settings-style={settingsModalStyle}
            data-peeking={peeking ? 'true' : undefined}
            data-interacting={interacting ? 'true' : undefined}
            initialFocus={false}
            style={
              rect
                ? {
                    left: `${rect.x}px`,
                    top: `${rect.y}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`,
                  }
                : undefined
            }
            className={cn(
              'lg-window text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 fixed z-50 overflow-hidden rounded-2xl text-sm outline-none sm:rounded-[22px]',
              !rect &&
                'start-1/2 top-1/2 h-[min(86svh,700px)] w-[min(920px,calc(100vw-1rem))] -translate-x-1/2 -translate-y-1/2 sm:h-[min(680px,calc(100svh-3rem))] sm:w-[min(920px,calc(100vw-2rem))] rtl:translate-x-1/2',
            )}
          >
            <DialogPrimitive.Title className="sr-only">{m.settings_title()}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">
              {SETTINGS_SECTIONS[section].description}
            </DialogPrimitive.Description>

            {RESIZE_HANDLES.map(({ edge, className }) => (
              <div
                key={edge}
                aria-hidden="true"
                data-resize-edge={edge}
                onPointerDown={startResize(edge)}
                className={cn('absolute z-30 hidden touch-none md:block', className)}
              />
            ))}

            <SettingsWorkspace
              section={section}
              modalStyle={settingsModalStyle}
              canGoBack={historyIndex > 0}
              canGoForward={historyIndex < history.length - 1}
              onGoBack={goBack}
              onGoForward={goForward}
              onSectionChange={selectSection}
              onClose={() => handleOpenChange(false)}
              peeking={peeking}
              onPeekingChange={setPeeking}
              onDragStart={startDrag}
              onResetGeometry={resetGeometry}
              account={{
                name: displayName,
                subtitle: user?.username ? `@${user.username}` : m.settings_account_subtitle(),
                avatarUrl: user?.avatarUrl || '/images/avatar.jpg',
                initial,
              }}
              items={{
                appearance: [
                  {
                    title: m.settings_color_mode(),
                    description: m.settings_color_mode_description(),
                    keywords: m.settings_color_mode_keywords(),
                    control: (
                      <FrostedSegmented
                        value={theme}
                        options={THEME_OPTIONS}
                        onChange={setTheme}
                        ariaLabel={m.settings_color_mode()}
                      />
                    ),
                  },
                  {
                    title: m.settings_modal_style(),
                    description: m.settings_modal_style_description(),
                    keywords: m.settings_modal_style_keywords(),
                    control: (
                      <FrostedSegmented
                        value={settingsModalStyle}
                        options={MODAL_STYLE_OPTIONS}
                        onChange={setSettingsModalStyle}
                        ariaLabel={m.settings_modal_style()}
                      />
                    ),
                  },
                  {
                    title: m.settings_theme_color(),
                    description: m.settings_theme_color_description(),
                    keywords: m.settings_theme_color_keywords(),
                    control: <ThemeColorPicker />,
                  },
                  {
                    title: m.settings_light_background(),
                    description: m.settings_light_background_description(),
                    keywords: [
                      m.settings_background_white(),
                      m.settings_background_mist(),
                      m.settings_background_warm(),
                      m.settings_background_custom(),
                    ].join(' '),
                    control: (
                      <FrostedBackgroundPicker
                        value={lightBackground}
                        options={[
                          { value: 'default', label: m.settings_background_default() },
                          { value: 'white', label: m.settings_background_white() },
                          { value: 'mist', label: m.settings_background_mist() },
                          { value: 'warm', label: m.settings_background_warm() },
                          { value: 'custom', label: m.settings_background_custom() },
                        ]}
                        onChange={setLightBackground}
                        customColor={customLightBackground}
                        onCustomColorChange={setCustomLightBackground}
                        customColorLabel={m.settings_custom_light_background_color()}
                        ariaLabel={m.settings_light_background()}
                      />
                    ),
                  },
                  {
                    title: m.settings_dark_background(),
                    description: m.settings_dark_background_description(),
                    keywords: [
                      m.settings_background_cool(),
                      m.settings_background_charcoal(),
                      m.settings_background_black(),
                      m.settings_background_custom(),
                    ].join(' '),
                    control: (
                      <FrostedBackgroundPicker
                        value={darkBackground}
                        options={[
                          {
                            value: 'black',
                            label: m.settings_background_default(),
                            title: m.settings_background_black(),
                          },
                          { value: 'cool', label: m.settings_background_cool() },
                          { value: 'charcoal', label: m.settings_background_charcoal() },
                          { value: 'custom', label: m.settings_background_custom() },
                        ]}
                        onChange={setDarkBackground}
                        customColor={customDarkBackground}
                        onCustomColorChange={setCustomDarkBackground}
                        customColorLabel={m.settings_custom_background_color()}
                        ariaLabel={m.settings_dark_background()}
                      />
                    ),
                  },
                  {
                    title: m.settings_sidebar_theme(),
                    description: !capabilities.supportsSidebarTheme
                      ? m.settings_layout_option_unavailable()
                      : isGlobalDark
                        ? m.settings_dark_mode_surface_hint()
                        : m.settings_sidebar_theme_description(),
                    keywords: m.settings_sidebar_theme_keywords(),
                    control: (
                      <FrostedSegmented
                        value={sidebarTheme}
                        options={SURFACE_THEME_OPTIONS}
                        onChange={setSidebarTheme}
                        ariaLabel={m.settings_sidebar_theme()}
                        disabled={!capabilities.supportsSidebarTheme}
                      />
                    ),
                  },
                  {
                    title: m.settings_header_theme(),
                    description: !capabilities.supportsHeaderTheme
                      ? m.settings_layout_option_unavailable()
                      : isGlobalDark
                        ? m.settings_dark_mode_surface_hint()
                        : m.settings_header_theme_description(),
                    keywords: m.settings_header_theme_keywords(),
                    control: (
                      <FrostedSegmented
                        value={headerTheme}
                        options={SURFACE_THEME_OPTIONS}
                        onChange={setHeaderTheme}
                        ariaLabel={m.settings_header_theme()}
                        disabled={!capabilities.supportsHeaderTheme}
                      />
                    ),
                  },
                  {
                    title: m.settings_restore_preferences(),
                    description: m.settings_restore_preferences_description(),
                    control: (
                      <AlertDialog>
                        <AlertDialogPrimitive.Trigger
                          render={
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="lg-pill border-transparent shadow-none"
                            />
                          }
                        >
                          <RotateCcw />
                          {m.settings_restore_defaults()}
                        </AlertDialogPrimitive.Trigger>
                        <AlertDialogContent
                          data-settings-style={settingsModalStyle}
                          className="lg-subdialog"
                        >
                          <AlertDialogHeader>
                            <AlertDialogTitle>
                              {m.settings_confirm_restore_preferences()}
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                              {m.settings_restore_preferences_description()}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>{m.settings_cancel()}</AlertDialogCancel>
                            <AlertDialogCancel variant="default" onClick={handleResetAll}>
                              {m.settings_restore_defaults()}
                            </AlertDialogCancel>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    ),
                  },
                ],
                accessibility: [
                  {
                    title: m.settings_color_vision(),
                    description: m.settings_color_vision_description(),
                    keywords: m.settings_color_vision_keywords(),
                    control: (
                      <FrostedSegmented
                        value={colorVision}
                        options={[
                          { value: 'standard', label: m.settings_vision_standard() },
                          { value: 'red-green', label: m.settings_vision_red_green() },
                          { value: 'blue-yellow', label: m.settings_vision_blue_yellow() },
                          { value: 'monochrome', label: m.settings_vision_monochrome() },
                        ]}
                        onChange={setColorVision}
                        ariaLabel={m.settings_color_vision()}
                      />
                    ),
                  },
                  {
                    title: m.settings_enhanced_focus(),
                    description: m.settings_enhanced_focus_description(),
                    control: (
                      <Checkbox
                        aria-label={m.settings_enhanced_focus()}
                        checked={enhancedFocus}
                        onCheckedChange={setEnhancedFocus}
                      />
                    ),
                  },
                  ...(
                    [
                      [
                        'reduced-motion',
                        m.settings_reduced_motion(),
                        m.settings_reduced_motion_description(),
                      ],
                      [
                        'reduced-transparency',
                        m.settings_reduced_transparency(),
                        m.settings_reduced_transparency_description(),
                      ],
                      [
                        'increased-contrast',
                        m.settings_increased_contrast(),
                        m.settings_increased_contrast_description(),
                      ],
                    ] as const
                  ).map(([preference, title, description]) => ({
                    title,
                    description,
                    control: (
                      <FrostedSegmented
                        value={accessibility[preference] ? 'always' : 'system'}
                        options={[
                          { value: 'system', label: m.settings_system_theme() },
                          { value: 'always', label: m.settings_accessibility_always() },
                        ]}
                        onChange={(value) => setAccessibilityToggle(preference, value === 'always')}
                        ariaLabel={title}
                      />
                    ),
                  })),
                  {
                    title: m.settings_text_scale(),
                    control: (
                      <FrostedSegmented
                        value={textScale}
                        options={[
                          { value: '100', label: '100%' },
                          { value: '110', label: '110%' },
                          { value: '125', label: '125%' },
                        ]}
                        onChange={setTextScale}
                        ariaLabel={m.settings_text_scale()}
                      />
                    ),
                  },
                ],
                layout: [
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
                        {fullscreen === 'active'
                          ? m.settings_fullscreen_exit()
                          : m.settings_fullscreen_enter()}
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
                    control: (
                      <div className="flex w-full items-center gap-3 @lg/settings-panel:w-64">
                        <FrostedSlider
                          min={SIDEBAR_MIN_WIDTH}
                          max={SIDEBAR_MAX_WIDTH}
                          step={4}
                          disabled={!capabilities.supportsSidebarWidth}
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
                            disabled={!capabilities.supportsSidebarWidth}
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
                    ),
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
                      <Switch.Root
                        aria-label={m.settings_tab_cache()}
                        checked={tabCacheEnabled}
                        onCheckedChange={setTabCacheEnabled}
                        className="bg-input focus-visible:ring-ring focus-visible:ring-offset-background data-checked:bg-primary inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                      >
                        <Switch.Thumb className="bg-background size-4 rounded-full shadow-sm transition-transform data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
                      </Switch.Root>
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
                            <span className="text-muted-foreground">
                              {m.settings_horizontal_padding()}
                            </span>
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
                            <span className="text-muted-foreground">
                              {m.settings_vertical_padding()}
                            </span>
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
                ],
                tables: [
                  {
                    title: m.settings_table_density(),
                    description: m.settings_table_density_description(),
                    control: (
                      <FrostedSegmented
                        ariaLabel={m.settings_table_density()}
                        options={TABLE_DENSITY_OPTIONS}
                        value={tableDensity}
                        onChange={setTableDensity}
                      />
                    ),
                  },
                  {
                    title: m.settings_table_pin_actions(),
                    description: m.settings_table_pin_actions_description(),
                    control: (
                      <Switch.Root
                        aria-label={m.settings_table_pin_actions()}
                        checked={pinTableActions}
                        onCheckedChange={setPinTableActions}
                        className="bg-input focus-visible:ring-ring focus-visible:ring-offset-background data-checked:bg-primary inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                      >
                        <Switch.Thumb className="bg-background size-4 rounded-full shadow-sm transition-transform data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
                      </Switch.Root>
                    ),
                  },
                  {
                    title: m.settings_table_action_separator(),
                    description: m.settings_table_action_separator_description(),
                    control: (
                      <FrostedSegmented
                        ariaLabel={m.settings_table_action_separator()}
                        options={[
                          { value: 'shadow', label: m.settings_table_action_separator_shadow() },
                          { value: 'border', label: m.settings_table_action_separator_border() },
                        ]}
                        value={tableActionSeparator}
                        onChange={setTableActionSeparator}
                      />
                    ),
                  },
                  {
                    title: m.settings_table_action_button_type(),
                    description: m.settings_table_action_button_type_description(),
                    control: (
                      <FrostedSegmented
                        ariaLabel={m.settings_table_action_button_type()}
                        options={[
                          { value: 'icon', label: m.settings_table_action_button_icon() },
                          { value: 'text', label: m.settings_table_action_button_text() },
                        ]}
                        value={tableActionButtonType}
                        onChange={setTableActionButtonType}
                      />
                    ),
                  },
                  {
                    title: m.settings_scroll_mode(),
                    description: m.settings_scroll_description(),
                    keywords: m.settings_scroll_keywords(),
                    detail: (
                      <div
                        role="group"
                        aria-label={m.settings_table_scroll_mode()}
                        className="grid gap-3 sm:grid-cols-2"
                      >
                        <FrostedPreviewCard
                          active={tableScrollMode === 'page'}
                          title={m.settings_page_scroll()}
                          description={m.settings_table_scroll_page_desc()}
                          preview={<TableScrollPreview mode="page" />}
                          onClick={() => setTableScrollMode('page')}
                        />
                        <FrostedPreviewCard
                          active={tableScrollMode === 'card'}
                          title={m.settings_card_scroll()}
                          description={m.settings_table_scroll_card_desc()}
                          preview={<TableScrollPreview mode="card" />}
                          onClick={() => setTableScrollMode('card')}
                        />
                      </div>
                    ),
                  },
                  ...(aiInstalled
                    ? [
                        {
                          title: m.settings_table_ai(),
                          description: m.settings_table_ai_description(),
                          control: (
                            <Switch.Root
                              aria-label={m.settings_table_ai()}
                              checked={showTableAi}
                              onCheckedChange={setShowTableAi}
                              className="bg-input focus-visible:ring-ring focus-visible:ring-offset-background data-checked:bg-primary inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                            >
                              <Switch.Thumb className="bg-background size-4 rounded-full shadow-sm transition-transform data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
                            </Switch.Root>
                          ),
                        },
                      ]
                    : []),
                ],
                shortcuts: (Object.keys(shortcutLabels) as AppHotkeyId[]).map((id) => ({
                  title: shortcutLabels[id](),
                  description:
                    id === 'command-menu.open' ? m.settings_shortcut_find_description() : undefined,
                  keywords: m.settings_shortcut_keywords(),
                  control: <ShortcutControl id={id} />,
                })),
                notifications: user
                  ? notificationToastKinds.flatMap((kind) => {
                      if (kind !== 'notice' && taskCenterPermissions.length === 0) {
                        return []
                      }
                      const title = {
                        notice: m.settings_notification_notice,
                        import: m.settings_notification_import,
                        export: m.settings_notification_export,
                      }[kind]()
                      return [
                        {
                          title,
                          control: (
                            <NotificationPreferenceControl
                              userId={user.id}
                              kind={kind}
                              label={title}
                            />
                          ),
                        },
                      ]
                    })
                  : [],
                profile: [
                  {
                    title: m.settings_avatar(),
                    control: (
                      <Avatar className="size-10 ring-1 ring-white/25">
                        <AvatarImage src={user?.avatarUrl || '/images/avatar.jpg'} alt="" />
                        <AvatarFallback>
                          {initial ?? <UserRound className="size-4" />}
                        </AvatarFallback>
                      </Avatar>
                    ),
                  },
                  {
                    title: m.settings_display_name(),
                    description: user?.name ?? m.settings_unset(),
                    keywords: m.settings_display_name_keywords(),
                    control: (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!user}
                        className="lg-pill border-transparent shadow-none"
                        onClick={() => setProfileDialogOpen(true)}
                      >
                        <Pencil className="size-3.5" />
                        {m.settings_edit()}
                      </Button>
                    ),
                  },
                  {
                    title: m.settings_username(),
                    description: user?.username ? `@${user.username}` : m.settings_username_unset(),
                    keywords: m.settings_username_keywords(),
                    control: (
                      <span className="text-muted-foreground text-xs">
                        {m.settings_password_sign_in()}
                      </span>
                    ),
                  },
                ],
                security: [
                  {
                    title: m.settings_passkey(),
                    description: m.settings_passkey_description(),
                    keywords: m.settings_passkey_keywords(),
                    detail: <PasskeySettings />,
                  },
                  {
                    title: m.settings_change_password(),
                    description: m.settings_change_password_description(),
                    keywords: m.settings_change_password_keywords(),
                    control: (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="lg-pill border-transparent shadow-none"
                        onClick={() => setPasswordDialogOpen(true)}
                      >
                        <KeyRound className="size-3.5" />
                        {m.settings_change_password()}
                      </Button>
                    ),
                  },
                  {
                    title: m.settings_two_factor(),
                    description: m.settings_two_factor_description(),
                    keywords: m.settings_two_factor_keywords(),
                    control: (
                      <div className="flex items-center gap-2">
                        {user?.twoFactorEnabled ? (
                          <StatusBadge tone="success">{m.settings_enabled()}</StatusBadge>
                        ) : (
                          <StatusBadge tone="neutral">{m.settings_disabled()}</StatusBadge>
                        )}
                        <Button
                          type="button"
                          disabled={user?.twoFactorRequired && user.twoFactorEnabled}
                          variant={user?.twoFactorEnabled ? 'outline' : 'default'}
                          size="sm"
                          className={
                            user?.twoFactorEnabled
                              ? 'lg-pill border-transparent shadow-none'
                              : undefined
                          }
                          onClick={() =>
                            user?.twoFactorEnabled
                              ? setTwoFactorDisableOpen(true)
                              : setTwoFactorEnableOpen(true)
                          }
                        >
                          <Smartphone className="size-3.5" />
                          {user?.twoFactorEnabled
                            ? user.twoFactorRequired
                              ? m.step_up_required_badge()
                              : m.settings_disable_2fa()
                            : m.settings_enable_2fa()}
                        </Button>
                      </div>
                    ),
                  },
                  {
                    title: m.settings_active_sessions(),
                    description: m.settings_active_sessions_description(),
                    keywords: m.settings_active_sessions_keywords(),
                    detail: <ActiveSessionsSettings />,
                  },
                  ...(user?.twoFactorEnabled
                    ? [
                        {
                          title: m.settings_recovery_codes(),
                          description: m.settings_recovery_codes_description(),
                          control: (
                            <Button
                              variant="outline"
                              size="sm"
                              className="lg-pill"
                              onClick={() => setRecoveryCodesOpen(true)}
                            >
                              {m.settings_recovery_regenerate()}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ],
                access: [
                  {
                    title: m.settings_department(),
                    description: user?.departmentName ?? m.settings_unassigned(),
                  },
                  {
                    title: m.settings_data_access(),
                    description: dataScopeLabel,
                    keywords: m.settings_data_access_keywords(),
                  },
                  {
                    title: m.settings_roles(),
                    description: user?.roles.length
                      ? user.roles.join(getLocale() === 'en' ? ', ' : '、')
                      : m.settings_unassigned(),
                    control: user?.isSuperAdmin ? (
                      <Badge variant="secondary">{m.settings_super_admin()}</Badge>
                    ) : null,
                  },
                  {
                    title: m.settings_user_id(),
                    description: user?.id ?? '—',
                    keywords: m.settings_user_id_keywords(),
                    control: user?.id ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label={m.settings_copy()}
                        className="lg-pill border-transparent shadow-none"
                        onClick={() => void handleCopyUserId()}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    ) : null,
                  },
                  {
                    title: m.settings_granted_permissions(),
                    detail: (
                      <div className="flex flex-wrap gap-1.5">
                        {user?.isSuperAdmin ? (
                          <Badge variant="secondary">{m.settings_super_admin_access()}</Badge>
                        ) : user?.permissions.length ? (
                          user.permissions.map((permission) => (
                            <Badge
                              key={permission}
                              variant="outline"
                              className="h-auto max-w-full font-mono wrap-anywhere whitespace-normal"
                            >
                              {permission}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-muted-foreground text-xs">
                            {m.settings_no_permissions()}
                          </span>
                        )}
                      </div>
                    ),
                  },
                ],
              }}
            />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {user ? (
        <ProfileDialog
          open={profileDialogOpen}
          onOpenChange={setProfileDialogOpen}
          profile={user}
        />
      ) : null}

      <ChangePasswordDialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen} />

      <TwoFactorEnableDialog open={twoFactorEnableOpen} onOpenChange={setTwoFactorEnableOpen} />

      <TwoFactorDisableDialog open={twoFactorDisableOpen} onOpenChange={setTwoFactorDisableOpen} />

      {open && recoveryCodesOpen && user?.twoFactorEnabled ? (
        <RegenerateRecoveryCodesDialog key={user.id} onClose={() => setRecoveryCodesOpen(false)} />
      ) : null}
    </>
  )
}
