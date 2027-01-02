import { resolveTabMeta } from '@/app/routing/route-tabs'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useLayout } from '@/context/layout-provider'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useTabsStore } from '@/stores/tabs-store'
import { useNavigate, useRouter } from '@tanstack/react-router'
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Pin,
  PinOff,
  RefreshCw,
  X,
  XCircle,
} from 'lucide-react'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'

import { registerTabDrag } from './tab-drag'
import { TabOutline } from './tab-outline'

interface ScrollState {
  readonly hasOverflow: boolean
  readonly canLeft: boolean
  readonly canRight: boolean
}

const INITIAL_SCROLL_STATE: ScrollState = { hasOverflow: false, canLeft: false, canRight: false }

// 与左右渐隐层等宽：激活标签必须滚到渐隐层之外，否则右缘会一直显得被裁掉、像没滚。
const EDGE_FADE_PX = 32

export function TabBar() {
  const navigate = useNavigate()
  const router = useRouter()
  const { tabBarStyle, tabBarBackground } = useLayout()
  const isMobile = useIsMobile()
  const isFused = tabBarStyle === 'fused'
  const tabs = useTabsStore((state) => state.tabs)
  const activeKey = useTabsStore((state) => state.activeKey)
  const closeTab = useTabsStore((state) => state.closeTab)
  const closeOtherTabs = useTabsStore((state) => state.closeOtherTabs)
  const closeLeftTabs = useTabsStore((state) => state.closeLeftTabs)
  const closeRightTabs = useTabsStore((state) => state.closeRightTabs)
  const closeAllTabs = useTabsStore((state) => state.closeAllTabs)
  const togglePinTab = useTabsStore((state) => state.togglePinTab)
  const refreshTab = useTabsStore((state) => state.refreshTab)

  const listRef = useRef<HTMLDivElement>(null)
  const closingKey = useRef<string | null>(null)
  const [scrollState, setScrollState] = useState<ScrollState>(INITIAL_SCROLL_STATE)

  // 有滚动按钮时首项不再贴边，保留完整圆角。
  const flushStart = isFused && !isMobile && !scrollState.hasOverflow
  const activeTab = tabs.find((item) => item.key === activeKey)
  const activeIndex = tabs.findIndex((item) => item.key === activeKey)
  const hasClosableLeft = tabs.some((item, index) => index < activeIndex && !item.pinned)
  const hasClosableRight = tabs.some((item, index) => index > activeIndex && !item.pinned)
  const hasClosableOther = tabs.some((item) => item.key !== activeKey && !item.pinned)
  const hasAnyClosable = tabs.some((item) => !item.pinned)

  const onResize = useEffectEvent(() => {
    syncScrollState()
    revealActiveTab(activeKey)
  })

  // 观测滚动容器的尺寸与位置：只有真正溢出时才展示左右滚动按钮与边缘渐隐，
  // 并在可视宽度变化（如滚动按钮出现挤压）后重新校正激活标签位置。
  useLayoutEffect(() => {
    syncScrollState()
    const el = listRef.current
    if (!el) {
      return
    }
    const observer = new ResizeObserver(() => {
      onResize()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const dragged = useRef(false)
  useLayoutEffect(() => {
    if (listRef.current && !isMobile) {
      return registerTabDrag(listRef.current, (key, target) => {
        dragged.current = true
        useTabsStore.getState().moveTab(key, target)
      })
    }
  }, [tabs, isMobile])

  // 新建、切换或重排标签（固定/取消固定会改变顺序）时把当前标签滚入可视区，
  // 并预留与边缘渐隐等宽的留白，避免激活标签压在渐隐层下看起来「没有滚动」。
  useLayoutEffect(() => {
    syncScrollState()
    // 拖动非活动标签后保留落点所在的滚动位置。
    if (!dragged.current) {
      revealActiveTab(activeKey)
    }
    dragged.current = false
    if (closingKey.current && !tabs.some((tab) => tab.key === closingKey.current)) {
      closingKey.current = null
      listRef.current
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected=true]')
        ?.focus({ preventScroll: true })
    }
  }, [activeKey, tabs, isFused, isMobile])

  function revealActiveTab(key: string) {
    const el = listRef.current
    if (!el) {
      return
    }
    const target = Array.from(el.querySelectorAll<HTMLElement>('[data-tab-key]')).find(
      (node) => node.dataset.tabKey === key,
    )
    if (!target) {
      return
    }
    const container = el.getBoundingClientRect()
    const rect = target.getBoundingClientRect()
    // 左右都把触发范围放宽到可视区三分之一（至少一个渐隐层宽度），
    // 这样点击「偏后/偏前」但仍完整可见的标签也会自动滚动，顺带露出相邻的标签，
    // 而不是只有贴边被裁到的那个标签才触发滚动。
    const gutter = Math.max(EDGE_FADE_PX, el.clientWidth / 3)
    const visibleStart = container.left + gutter
    const visibleEnd = container.left + el.clientWidth - gutter
    let delta = 0
    if (rect.left < visibleStart) {
      delta = rect.left - visibleStart
    } else if (rect.right > visibleEnd) {
      delta = rect.right - visibleEnd
    }
    if (Math.abs(delta) < 1) {
      return
    }
    el.scrollTo({ left: el.scrollLeft + delta })
  }

  function syncScrollState() {
    const el = listRef.current
    if (!el) {
      setScrollState(INITIAL_SCROLL_STATE)
      return
    }
    const maxScroll = el.scrollWidth - el.clientWidth
    const next: ScrollState = {
      hasOverflow: maxScroll > 1,
      canLeft: el.scrollLeft > 1,
      canRight: el.scrollLeft < maxScroll - 1,
    }
    setScrollState((prev) =>
      prev.hasOverflow === next.hasOverflow &&
      prev.canLeft === next.canLeft &&
      prev.canRight === next.canRight
        ? prev
        : next,
    )
  }

  function handleScrollBy(direction: -1 | 1) {
    const el = listRef.current
    if (!el) {
      return
    }
    el.scrollBy({ left: direction * Math.max(el.clientWidth * 0.6, 160) })
  }

  function handleSelectTab(href: string) {
    void navigate({ to: href })
  }

  async function navigateBeforeClosing(href: string, close: () => void) {
    const request = crypto.randomUUID()
    await navigate({ to: href, state: { tabCloseRequest: request } })
    if (router.state.location.state.tabCloseRequest === request) {
      close()
    }
  }

  function handleCloseTab(key: string) {
    const focused = document.activeElement?.closest<HTMLElement>('[data-tab-key]')
    function close() {
      closingKey.current = focused?.dataset.tabKey === key ? key : null
      return closeTab(key)
    }
    if (activeTab?.activeOnly && key === activeKey && !activeTab.pinned) {
      const nextTab = tabs.at(activeIndex + 1) ?? tabs.at(activeIndex - 1)
      if (nextTab) {
        void navigateBeforeClosing(nextTab.href, close)
      }
      return
    }
    const nextHref = close()
    if (nextHref) {
      void navigate({ to: nextHref })
    }
  }

  function handleCloseAll() {
    const firstPinned = tabs.find((tab) => tab.pinned)
    if (activeTab?.activeOnly && firstPinned && firstPinned.key !== activeKey) {
      void navigateBeforeClosing(firstPinned.href, closeAllTabs)
      return
    }
    const nextHref = closeAllTabs()
    void navigate({ to: nextHref })
  }

  function handleRefresh() {
    if (activeTab?.activeOnly) {
      window.location.reload()
      return
    }
    refreshTab(activeKey)
  }

  return (
    <div
      data-slot="tab-bar"
      data-tab-bar-style={tabBarStyle}
      className={cn(
        'relative flex h-10 items-center justify-between gap-2 overflow-clip px-3',
        isMobile ? 'border-border/70 border-b' : isFused && 'h-8.5 ps-1',
        flushStart && 'ps-0',
        !isMobile && tabBarBackground === 'tinted' && 'tab-bar-tinted',
      )}
    >
      <div data-tab-track="" className="flex h-full min-w-0 flex-1 items-center gap-1">
        {!isMobile && scrollState.hasOverflow && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="relative z-3 shrink-0"
            disabled={!scrollState.canLeft}
            title={m.tab_scroll_left()}
            aria-label={m.tab_scroll_left()}
            onClick={() => handleScrollBy(-1)}
          >
            <ChevronLeft className="size-3.5" />
          </Button>
        )}

        <div className={cn('relative h-full min-w-0 flex-1', !isMobile && 'tab-bar-viewport')}>
          {scrollState.canLeft && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute start-0 top-0 bottom-0 z-10 w-8 bg-linear-to-r from-[var(--tab-bar-track,var(--background))] to-transparent"
            />
          )}
          {scrollState.canRight && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute end-0 top-0 bottom-0 z-10 w-8 bg-linear-to-l from-[var(--tab-bar-track,var(--background))] to-transparent"
            />
          )}
          <div
            ref={listRef}
            role="tablist"
            aria-label={m.tab_list_label()}
            onScroll={syncScrollState}
            className={cn(
              'no-scrollbar relative flex h-full overflow-x-auto overflow-y-hidden motion-safe:scroll-smooth',
              !isMobile && 'tab-bar-list',
              isMobile
                ? 'items-stretch gap-2'
                : isFused
                  ? 'items-end gap-0.5 ps-[8px] pe-3'
                  : 'items-center gap-1 py-1',
              flushStart && 'ps-0',
            )}
          >
            {!isMobile && (
              <TabOutline
                key={tabBarStyle}
                activeKey={activeKey}
                fused={isFused}
                flushLeft={flushStart && activeKey === tabs[0]?.key}
                tabs={tabs}
              />
            )}
            {tabs.map((tab, index) => {
              const isActive = tab.key === activeKey
              const actionVisibility = isActive
                ? 'opacity-80 hover:opacity-100'
                : 'hidden opacity-0 group-hover:opacity-80 focus-visible:opacity-100 md:block'
              const { icon: Icon } = resolveTabMeta(tab.key)
              return (
                <div
                  key={tab.key}
                  data-pinned={tab.pinned}
                  data-tab-key={tab.key}
                  data-active={isActive}
                  onClick={() => handleSelectTab(tab.href)}
                  onMouseDown={(event) => {
                    if (event.button === 1 && !tab.pinned) {
                      event.preventDefault()
                      handleCloseTab(tab.key)
                    }
                  }}
                  className={cn(
                    'group relative flex shrink-0 cursor-pointer items-center text-[0.8125rem] transition-colors select-none',
                    'data-[dragging]:z-5 data-[dragging]:bg-background data-[dragging]:shadow-md',
                    isMobile
                      ? 'text-muted-foreground gap-1.5 px-1.5 data-[active=true]:text-foreground data-[active=true]:font-semibold data-[active=true]:after:absolute data-[active=true]:after:inset-x-1 data-[active=true]:after:bottom-0 data-[active=true]:after:h-0.5 data-[active=true]:after:rounded-full data-[active=true]:after:bg-primary'
                      : isFused
                        ? cn(
                            'z-3 h-full gap-1.5 rounded-t-lg px-2',
                            flushStart && index === 0 && 'ps-4',
                            isActive
                              ? 'text-foreground font-medium'
                              : 'text-muted-foreground hover:text-foreground hover:before:bg-foreground/[0.06] before:pointer-events-none before:absolute before:inset-x-0 before:inset-y-1 before:-z-1 before:rounded-md before:transition-colors',
                          )
                        : cn(
                            'z-3 h-[26px] gap-1.5 rounded-md border px-3',
                            isActive
                              ? 'text-foreground border-transparent font-medium'
                              : 'text-muted-foreground hover:border-border/60 hover:bg-muted/40 hover:text-foreground border-transparent',
                          ),
                  )}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    className="focus-visible:outline-ring inline-flex items-center gap-1.5 rounded-xs focus-visible:outline-2 focus-visible:outline-offset-1"
                    onKeyDown={(event) => {
                      if (event.altKey || event.metaKey || event.ctrlKey) {
                        return
                      }
                      if (
                        event.shiftKey &&
                        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
                      ) {
                        event.preventDefault()
                        const to = index + (event.key === 'ArrowLeft' ? -1 : 1)
                        if (to > 0 && to < tabs.length) {
                          useTabsStore.getState().moveTab(tab.key, tabs[to].key)
                        }
                        return
                      }
                      if (event.key === 'Delete' && !tab.pinned) {
                        event.preventDefault()
                        handleCloseTab(tab.key)
                        return
                      }
                      const next = {
                        ArrowLeft: (index + tabs.length - 1) % tabs.length,
                        ArrowRight: (index + 1) % tabs.length,
                        Home: 0,
                        End: tabs.length - 1,
                      }[event.key]
                      if (next === undefined) {
                        return
                      }
                      event.preventDefault()
                      listRef.current
                        ?.querySelectorAll<HTMLElement>('[role="tab"]')
                        [next]?.focus({ preventScroll: true })
                      handleSelectTab(tabs[next].href)
                    }}
                  >
                    {Icon && (
                      <Icon
                        className={cn(
                          'size-3.5 shrink-0',
                          isFused
                            ? cn(
                                'transition-[color,opacity] duration-200',
                                isActive
                                  ? 'text-primary opacity-100'
                                  : 'opacity-65 group-hover:opacity-90',
                              )
                            : 'opacity-80',
                        )}
                      />
                    )}
                    <span className="max-w-36 truncate">{tab.title}</span>
                  </button>
                  {tab.pinned ? (
                    tab.key === tabs[0]?.key ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'text-muted-foreground ms-0.5 hidden px-px py-0.5 transition-opacity md:block',
                          actionVisibility,
                        )}
                      >
                        <Pin className="size-3" />
                      </span>
                    ) : (
                      <button
                        type="button"
                        aria-label={m.tab_unpin_named({ title: tab.title })}
                        onClick={(event) => {
                          event.stopPropagation()
                          togglePinTab(tab.key)
                        }}
                        className={cn(
                          'text-muted-foreground hover:text-foreground ms-0.5 rounded-xs px-px py-0.5 transition-opacity',
                          actionVisibility,
                        )}
                      >
                        <Pin className="size-3" />
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      aria-label={m.tab_close_named({ title: tab.title })}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleCloseTab(tab.key)
                      }}
                      className={cn(
                        'text-muted-foreground hover:text-foreground ms-0.5 px-px py-0.5 transition-[opacity,background-color]',
                        isFused
                          ? 'hover:bg-foreground/10 rounded-full'
                          : 'hover:bg-accent rounded-xs',
                        actionVisibility,
                      )}
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </div>
              )
            })}
            {!isMobile && scrollState.hasOverflow && (
              <div aria-hidden="true" role="presentation" className="w-8 shrink-0" />
            )}
          </div>
        </div>

        {!isMobile && scrollState.hasOverflow && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="relative z-3 shrink-0"
            disabled={!scrollState.canRight}
            title={m.tab_scroll_right()}
            aria-label={m.tab_scroll_right()}
            onClick={() => handleScrollBy(1)}
          >
            <ChevronRight className="size-3.5" />
          </Button>
        )}
      </div>

      <div className="relative z-3 flex h-full shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="hidden size-7 md:inline-flex"
          title={m.tab_refresh()}
          aria-label={m.tab_refresh()}
          onClick={handleRefresh}
        >
          <RefreshCw className="size-3.5" />
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-full w-11 md:size-7"
                title={m.tab_actions()}
                aria-label={m.tab_actions()}
              />
            }
          >
            {isMobile ? <Ellipsis className="size-4" /> : <ChevronDown className="size-3.5" />}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onClick={handleRefresh}>
              <RefreshCw />
              {m.tab_refresh_current()}
            </DropdownMenuItem>
            {activeTab && activeTab.key !== tabs[0]?.key && (
              <DropdownMenuItem onClick={() => togglePinTab(activeTab.key)}>
                {activeTab.pinned ? <PinOff /> : <Pin />}
                {activeTab.pinned ? m.tab_unpin() : m.tab_pin()}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!hasClosableLeft} onClick={() => closeLeftTabs(activeKey)}>
              <ArrowLeftToLine />
              {m.tab_close_left()}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!hasClosableRight}
              onClick={() => closeRightTabs(activeKey)}
            >
              <ArrowRightToLine />
              {m.tab_close_right()}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!hasClosableOther}
              onClick={() => closeOtherTabs(activeKey)}
            >
              <X />
              {m.tab_close_others()}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!hasAnyClosable} onClick={handleCloseAll}>
              <XCircle />
              {m.tab_close_all()}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  )
}
