import { AdminHeader } from '@/components/layout/admin-header'
import { AppSidebar } from '@/components/layout/app-sidebar'
import { FullContentExit } from '@/components/layout/full-content-exit'
import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { MixedSidebar } from '@/components/layout/mixed-sidebar'
import { TabBar } from '@/components/layout/tab-bar'
import { SkipToMain } from '@/components/skip-to-main'
import { useLayout } from '@/context/layout-provider'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { type CSSProperties, type ReactNode } from 'react'

interface AdminShellProps {
  readonly children: ReactNode
}

const HEADER_HEIGHT = '3.5rem'

/**
 * 后台统一布局外壳：
 * - 全部 7 种布局复用同一条稳定的祖先 DOM 路径（admin-shell -> admin-body -> admin-content-column -> admin-viewport），
 *   确保切换布局模式时不卸载内部的 React 19 `<Activity>` 多标签缓存树；
 * - 统一注入 `--shell-header-height` / `--shell-tabbar-height` / `--shell-sticky-offset` CSS 变量，
 *   让卡片内滚动（`[data-layout=fixed]`）与设置页吸顶在所有布局下保持精确零溢出。
 */
export function AdminShell({ children }: AdminShellProps) {
  const { layoutMode, variant, sidebarTheme, tabBarStyle } = useLayout()
  const isMobile = useIsMobile()
  const capabilities = getLayoutCapabilities(layoutMode)

  const isHeaderFirst = capabilities.shellKind === 'header-first'
  const isSidebarFirst = capabilities.shellKind === 'sidebar-first'
  const isInset = capabilities.supportsSidebarVariant && variant === 'inset'
  const isSidebarDark = capabilities.supportsSidebarTheme && sidebarTheme === 'dark'

  const headerHeight = capabilities.hasHeader ? HEADER_HEIGHT : '0px'
  const tabBarHeight = capabilities.hasTabBar
    ? !isMobile && tabBarStyle === 'fused'
      ? '2.125rem'
      : '2.5rem'
    : '0px'
  const shellStyle = {
    '--shell-header-height': headerHeight,
    '--shell-tabbar-height': tabBarHeight,
    '--shell-sticky-offset': `calc(${headerHeight} + ${tabBarHeight})`,
  } as CSSProperties

  return (
    <div
      data-slot="admin-shell"
      data-layout-mode={layoutMode}
      data-shell-kind={capabilities.shellKind}
      data-shell-inset={isInset ? 'true' : undefined}
      data-shell-sidebar-dark={isSidebarDark ? 'true' : undefined}
      style={shellStyle}
      className={cn(
        'flex min-h-svh w-full flex-col',
        isInset && 'md:bg-sidebar',
        // 窄屏时外层也是弹性列，限制最大高度才能让表格滚动区收缩，底栏留在视口内。
        'has-[[data-active-route]_[data-layout=fixed]]:h-svh has-[[data-active-route]_[data-layout=fixed]]:max-h-svh has-[[data-active-route]_[data-layout=fixed]]:overflow-hidden',
      )}
    >
      <SkipToMain />

      {isHeaderFirst ? <AdminHeader className="sticky top-0 z-40" /> : null}

      <div data-slot="admin-body" className="flex min-h-0 w-full flex-1">
        {capabilities.sidebarKind === 'full' ? (
          <AppSidebar
            mode="full"
            showBrand={isSidebarFirst}
            topOffset={isHeaderFirst ? 'var(--shell-header-height)' : '0px'}
          />
        ) : capabilities.sidebarKind === 'sub' ? (
          <AppSidebar mode="sub" showBrand={false} topOffset="var(--shell-header-height)" />
        ) : capabilities.sidebarKind === 'mixed-double' ? (
          <>
            <AppSidebar mode="mobile-only" />
            <MixedSidebar mode="sidebar-mixed-nav" topOffset="0px" />
          </>
        ) : capabilities.sidebarKind === 'header-mixed-double' ? (
          <>
            <AppSidebar mode="mobile-only" />
            <MixedSidebar mode="header-mixed-nav" topOffset="var(--shell-header-height)" />
          </>
        ) : capabilities.hasHeader ? (
          <AppSidebar mode="mobile-only" />
        ) : null}

        <div
          key="admin-content-column"
          data-slot="admin-content-column"
          className={cn(
            '@container/content bg-background relative flex min-h-0 min-w-0 flex-1 flex-col',
            isInset && [
              'md:m-2 md:ms-0 md:overflow-clip md:rounded-xl md:shadow-sm md:peer-data-[state=collapsed]:ms-2',
              'dark:md:outline-border dark:md:outline-1',
            ],
          )}
        >
          {isSidebarFirst ? (
            <div
              data-slot="admin-sticky-bar"
              className="bg-background/95 sticky top-0 z-40 shrink-0 backdrop-blur-xs"
            >
              <AdminHeader />
              {capabilities.hasTabBar ? <TabBar /> : null}
            </div>
          ) : capabilities.hasTabBar ? (
            <div
              data-slot="admin-sticky-bar"
              className="bg-background/95 sticky top-(--shell-header-height) z-35 shrink-0 backdrop-blur-xs"
            >
              <TabBar />
            </div>
          ) : null}

          <div
            key="admin-viewport"
            id="content"
            tabIndex={-1}
            data-slot="admin-viewport"
            className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
          >
            {children}
          </div>
        </div>
      </div>

      <FullContentExit />
    </div>
  )
}
