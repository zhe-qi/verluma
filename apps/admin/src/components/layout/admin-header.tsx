import { Logo } from '@/assets/logo'
import { HeaderBreadcrumb } from '@/components/layout/header-breadcrumb'
import { HorizontalNav } from '@/components/layout/horizontal-nav'
import { getLayoutCapabilities } from '@/components/layout/layout-capabilities'
import { MobileHeaderActions } from '@/components/layout/mobile-header-actions'
import { LocaleSwitch } from '@/components/locale-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { ProposalReview } from '@/config/proposals.gen'
import { useLayout } from '@/context/layout-provider'
import { NotificationBell } from '@/features/system/notifications/notification-bell'
import { useIsMobile } from '@/hooks/use-mobile'
import { preloadRouteChunk } from '@/lib/route-chunks'
import { useSiteName } from '@/lib/startup-config'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Link } from '@tanstack/react-router'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'

interface AdminHeaderProps {
  readonly className?: string
  readonly children?: React.ReactNode
}

function HeaderBrand() {
  const siteName = useSiteName()

  return (
    <Link
      to="/"
      preload={false}
      onPointerEnter={() => preloadRouteChunk('/')}
      onFocus={() => preloadRouteChunk('/')}
      className="focus-visible:ring-ring me-2 flex shrink-0 items-center gap-2.5 rounded-md px-1 py-1 outline-none focus-visible:ring-2"
    >
      <Logo className="size-7 shrink-0" />
      <span className="text-header-foreground hidden max-w-40 truncate text-sm font-semibold tracking-tight sm:inline">
        {siteName}
      </span>
    </Link>
  )
}

export function AdminHeader({ className, children }: AdminHeaderProps) {
  const { layoutMode, headerTheme, tabBarBackground, mixedSidebarFixed, setMixedSidebarFixed } =
    useLayout()
  const isMobile = useIsMobile()
  const capabilities = getLayoutCapabilities(layoutMode)
  const hasHorizontalNav = capabilities.headerNavKind !== 'none'
  const showDesktopTrigger = capabilities.showSidebarTrigger || capabilities.isMixedDoubleSidebar
  const mixedSidebarAction = mixedSidebarFixed
    ? m.nav_collapse_sub_panel()
    : m.nav_expand_sub_panel()

  return (
    <header
      data-slot="admin-header"
      data-header-theme={headerTheme}
      className={cn(
        '@container/admin-header bg-header/95 text-header-foreground border-header-border z-40 h-14 w-full shrink-0 border-b backdrop-blur-xs',
        capabilities.hasTabBar &&
          !isMobile &&
          tabBarBackground === 'tinted' &&
          'border-b-transparent',
        className,
      )}
    >
      <div className="flex h-full items-center gap-1.5 px-3 sm:gap-2 sm:px-4">
        {/* 桌面端通顶布局品牌贴最左；移动端始终把抽屉按钮放在最左 */}
        {capabilities.showHeaderBrand ? <HeaderBrand /> : null}

        <SidebarTrigger
          variant="outline"
          className={cn(
            'shrink-0 max-md:order-first max-md:scale-110',
            !capabilities.showSidebarTrigger && 'md:hidden',
          )}
        />

        {capabilities.isMixedDoubleSidebar ? (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={mixedSidebarAction}
            title={mixedSidebarAction}
            className="hidden md:inline-flex"
            onClick={() => setMixedSidebarFixed(!mixedSidebarFixed)}
          >
            {mixedSidebarFixed ? (
              <PanelLeftClose className="rtl:rotate-180" />
            ) : (
              <PanelLeftOpen className="rtl:rotate-180" />
            )}
          </Button>
        ) : null}

        <Separator
          orientation="vertical"
          className={cn('h-5 shrink-0', !showDesktopTrigger && 'md:hidden')}
        />

        {capabilities.showBreadcrumb ? <HeaderBreadcrumb /> : null}

        {hasHorizontalNav ? (
          <HorizontalNav mode={capabilities.headerNavKind === 'all' ? 'all' : 'top-level'} />
        ) : null}

        {children}

        <div className="ms-auto flex shrink-0 items-center gap-1 sm:gap-2">
          <ProposalReview />
          {isMobile ? (
            <MobileHeaderActions />
          ) : (
            <>
              <Search className={cn(hasHorizontalNav && 'sm:w-36 lg:w-44 xl:w-52')} />
              <div className="ms-0.5 sm:ms-1">
                <NotificationBell />
              </div>
              <LocaleSwitch />
              <ThemeSwitch />
              <div className="ms-0.5 sm:ms-1">
                <ProfileDropdown />
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  )
}
