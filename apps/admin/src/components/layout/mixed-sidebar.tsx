import { preloadRouteChunk } from '@/app/routing/route-chunks'
import { SidebarLogo } from '@/assets/logo'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Button } from '@/components/ui/button'
import { useSidebar } from '@/components/ui/sidebar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useLayout } from '@/context/layout-provider'
import { useSiteName } from '@/lib/startup-config'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { Link, useNavigate } from '@tanstack/react-router'
import { Folder, Pin, PinOff } from 'lucide-react'
import { useEffect, useRef, useState, type ElementType } from 'react'

import { NavMenuItems } from './nav-group'
import {
  findFirstNavLeaf,
  getNavItemKey,
  isNavCollapsible,
  isNavItemActive,
  normalizeNavPath,
} from './navigation'
import { type NavItem } from './types'
import { useNavigation } from './use-navigation'

interface MixedSidebarProps {
  /** sidebar-mixed-nav: 左侧一级图标列 + 二级子面板；header-mixed-nav: 顶栏一级，左侧二级图标列 + 三级扩展面板 */
  readonly mode: 'sidebar-mixed-nav' | 'header-mixed-nav'
  /** 顶部通顶布局的顶栏偏移量 */
  readonly topOffset?: string
}

interface RailEntry {
  readonly key: string
  readonly title: string
  readonly icon: ElementType
  readonly isActive: boolean
  readonly directUrl?: string
  readonly children: readonly NavItem[]
}

const RAIL_WIDTH_PX = 76

export function MixedSidebar({ mode, topOffset = '0px' }: MixedSidebarProps) {
  const navigate = useNavigate()
  const siteName = useSiteName()
  const { sidebarTheme, mixedSidebarFixed, setMixedSidebarFixed } = useLayout()
  const { width: sidebarWidth } = useSidebar()
  const { href, visibleGroups, activeGroup, activeTrail } = useNavigation()

  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLElement>(null)
  const closeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setHoveredKey(null)
  }, [mode, activeGroup?.id])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
      }
    }
  }, [])

  const railEntries: RailEntry[] =
    mode === 'sidebar-mixed-nav'
      ? visibleGroups.map((group) => ({
          key: group.id,
          title: group.title,
          icon: group.icon ?? Folder,
          isActive: group.id === activeGroup?.id,
          children: group.items,
        }))
      : (activeGroup?.items ?? []).map((item, index) => {
          const isDir = isNavCollapsible(item)
          return {
            key: getNavItemKey(item, index),
            title: item.title,
            icon: item.icon ?? Folder,
            isActive: isNavItemActive(href, item, true),
            directUrl: isDir ? undefined : String(item.url),
            children: isDir ? item.items : [],
          }
        })

  const activeEntryKey =
    mode === 'sidebar-mixed-nav'
      ? (activeGroup?.id ?? railEntries.at(0)?.key ?? null)
      : (() => {
          const secondLevelNode = activeTrail?.items.at(0)
          if (secondLevelNode) {
            const idx = (activeGroup?.items ?? []).indexOf(secondLevelNode)
            return getNavItemKey(secondLevelNode, idx >= 0 ? idx : 0)
          }
          return railEntries.find((entry) => entry.isActive)?.key ?? railEntries.at(0)?.key ?? null
        })()

  const displayedKey = hoveredKey ?? activeEntryKey
  const displayedEntry =
    railEntries.find((entry) => entry.key === displayedKey) ??
    railEntries.find((entry) => entry.key === activeEntryKey) ??
    railEntries.at(0) ??
    null
  const hasSubItems = Boolean(displayedEntry && displayedEntry.children.length > 0)
  const isHoverPreview = !mixedSidebarFixed && hoveredKey !== null && hasSubItems
  const isPinnedOpen = mixedSidebarFixed && hasSubItems
  const showSubPanel = isPinnedOpen || isHoverPreview
  const activePanelId = displayedEntry ? `mixed-sidebar-panel-${displayedEntry.key}` : undefined

  const subPanelWidth = sidebarWidth
  const isSidebarFirst = mode === 'sidebar-mixed-nav'

  function cancelCloseTimer() {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  function scheduleCloseHover() {
    cancelCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      if (!panelRef.current?.querySelector(':focus-visible')) {
        setHoveredKey(null)
      }
    }, 120)
  }

  function handleRailClick(entry: RailEntry) {
    if (entry.directUrl) {
      setHoveredKey(null)
      if (normalizeNavPath(entry.directUrl) === '/settings') {
        useSettingsModalStore.getState().openSettings()
        return
      }
      void navigate({ to: entry.directUrl })
      return
    }
    const firstLeaf = findFirstNavLeaf(entry.children)
    if (firstLeaf) {
      if (normalizeNavPath(String(firstLeaf.url)) === '/settings') {
        setHoveredKey(null)
        useSettingsModalStore.getState().openSettings()
        return
      }
      void navigate({ to: firstLeaf.url })
    }
    if (!mixedSidebarFixed) {
      setHoveredKey(entry.key)
    }
  }

  const totalFlowWidth = RAIL_WIDTH_PX + (isPinnedOpen ? subPanelWidth : 0)

  return (
    <div
      data-slot="mixed-sidebar"
      data-mixed-mode={mode}
      data-sidebar-theme={sidebarTheme}
      onMouseEnter={cancelCloseTimer}
      onMouseLeave={scheduleCloseHover}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setHoveredKey(null)
        }
      }}
      style={
        {
          '--sidebar-top': topOffset,
        } as React.CSSProperties
      }
      className="text-sidebar-foreground relative hidden shrink-0 md:block"
    >
      {/* 文档流占位容器：固定展开时包含子面板宽度，悬停预览时不挤压主内容区 */}
      <div
        data-slot="mixed-sidebar-gap"
        style={{ width: totalFlowWidth }}
        className="h-full transition-[width] duration-200 ease-out"
      />

      {/* 固定定位主体：窄图标列 + 可固定/悬浮子面板 */}
      <div className="fixed start-0 top-(--sidebar-top,0px) bottom-0 z-45 flex h-[calc(100svh-var(--sidebar-top,0px))]">
        <aside
          ref={railRef}
          data-slot="mixed-sidebar-rail"
          aria-label={m.ui_sidebar_title()}
          style={{ width: RAIL_WIDTH_PX }}
          className="bg-sidebar border-sidebar-border flex h-full shrink-0 flex-col items-center border-e"
        >
          {isSidebarFirst ? (
            <div className="border-sidebar-border flex h-14 w-full shrink-0 items-center justify-center border-b">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Link
                      to="/"
                      preload={false}
                      aria-label={siteName}
                      onPointerEnter={() => preloadRouteChunk('/')}
                      className="focus-visible:ring-sidebar-ring flex size-10 items-center justify-center rounded-lg outline-none focus-visible:ring-2"
                    />
                  }
                >
                  <SidebarLogo />
                </TooltipTrigger>
                <TooltipContent side="right">{siteName}</TooltipContent>
              </Tooltip>
            </div>
          ) : null}

          <div className="no-scrollbar flex w-full flex-1 flex-col gap-1 overflow-y-auto px-1.5 py-2">
            {railEntries.map((entry) => {
              const Icon = entry.icon
              const isSelected = entry.key === displayedKey
              const firstLeaf = entry.directUrl
                ? { url: entry.directUrl }
                : findFirstNavLeaf(entry.children)

              const isExpanded = Boolean(
                showSubPanel && displayedEntry?.key === entry.key && entry.children.length > 0,
              )

              return (
                <button
                  key={entry.key}
                  type="button"
                  data-rail-key={entry.key}
                  data-sidebar="rail-item"
                  aria-current={entry.isActive ? 'true' : undefined}
                  aria-expanded={entry.children.length > 0 ? isExpanded : undefined}
                  aria-controls={isExpanded ? activePanelId : undefined}
                  title={entry.title}
                  onMouseEnter={() => {
                    cancelCloseTimer()
                    if (firstLeaf) {
                      preloadRouteChunk(firstLeaf.url)
                    }
                    if (
                      !panelRef.current?.querySelector(':focus-visible') &&
                      (!mixedSidebarFixed || entry.children.length > 0)
                    ) {
                      setHoveredKey(entry.key)
                    }
                  }}
                  onFocus={() => {
                    cancelCloseTimer()
                    if (firstLeaf) {
                      preloadRouteChunk(firstLeaf.url)
                    }
                    if (entry.children.length > 0) {
                      setHoveredKey(entry.key)
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      setHoveredKey(null)
                    }
                    if (event.key === 'ArrowRight' && entry.children.length > 0) {
                      event.preventDefault()
                      cancelCloseTimer()
                      setHoveredKey(entry.key)
                      const rail = event.currentTarget
                      requestAnimationFrame(() => {
                        if (rail === document.activeElement) {
                          panelRef.current
                            ?.querySelector<HTMLElement>('[data-sidebar="menu-button"]')
                            ?.focus()
                        }
                      })
                    }
                  }}
                  onClick={() => handleRailClick(entry)}
                  className={cn(
                    'focus-visible:ring-sidebar-ring flex w-full flex-col items-center justify-center gap-1 rounded-lg px-1 py-2 text-center transition-colors outline-none focus-visible:ring-2',
                    entry.isActive
                      ? 'bg-sidebar-active text-sidebar-active-foreground font-semibold [&>svg]:text-sidebar-primary [&>svg]:stroke-[2.25]'
                      : isSelected
                        ? 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
                        : 'text-sidebar-foreground/75 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
                  )}
                >
                  <Icon aria-hidden="true" className="size-4.5 shrink-0" />
                  <span className="line-clamp-1 w-full text-[0.6875rem] leading-tight">
                    {entry.title}
                  </span>
                </button>
              )
            })}
          </div>

          {isSidebarFirst ? (
            <div className="border-sidebar-border flex w-full shrink-0 items-center justify-center border-t py-2.5">
              <ProfileDropdown />
            </div>
          ) : null}
        </aside>

        {showSubPanel && displayedEntry ? (
          <div
            ref={panelRef}
            id={activePanelId}
            onFocusCapture={cancelCloseTimer}
            // 菜单项的提示层会截断 Escape 冒泡，先处理返回一级导航。
            onKeyDownCapture={(event) => {
              if (event.defaultPrevented || (event.key !== 'Escape' && event.key !== 'ArrowLeft')) {
                return
              }
              event.preventDefault()
              railRef.current
                ?.querySelector<HTMLElement>('[data-rail-key][aria-expanded=true]')
                ?.focus()
              if (event.key === 'Escape' && !mixedSidebarFixed) {
                setHoveredKey(null)
              }
            }}
            role="region"
            aria-label={displayedEntry.title}
            data-slot="mixed-sidebar-panel"
            data-pinned={isPinnedOpen ? 'true' : 'false'}
            style={{ width: subPanelWidth }}
            className={cn(
              'bg-sidebar border-sidebar-border flex h-full shrink-0 flex-col border-e transition-shadow duration-200',
              isHoverPreview && 'shadow-xl',
            )}
          >
            <div className="border-sidebar-border flex h-14 shrink-0 items-center justify-between gap-2 border-b px-3.5">
              <span className="text-sidebar-foreground truncate text-sm font-semibold">
                {displayedEntry.title}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={mixedSidebarFixed ? m.nav_unpin_sub_panel() : m.nav_pin_sub_panel()}
                title={mixedSidebarFixed ? m.nav_unpin_sub_panel() : m.nav_pin_sub_panel()}
                onClick={() => {
                  if (mixedSidebarFixed) {
                    setHoveredKey(displayedEntry.key)
                  }
                  setMixedSidebarFixed(!mixedSidebarFixed)
                }}
                className="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground shrink-0"
              >
                {mixedSidebarFixed ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
              </Button>
            </div>

            <div className="no-scrollbar flex-1 overflow-y-auto px-2 py-2">
              {displayedEntry.children.length > 0 ? (
                <NavMenuItems items={displayedEntry.children} href={href} indentTopLevel={false} />
              ) : (
                <p className="text-muted-foreground px-2 py-6 text-center text-xs">
                  {m.nav_empty_submenu()}
                </p>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
