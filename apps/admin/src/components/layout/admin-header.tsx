import { Header } from '@/components/layout/header'
import { HeaderBreadcrumb } from '@/components/layout/header-breadcrumb'
import { TabBar } from '@/components/layout/tab-bar'
import { LocaleSwitch } from '@/components/locale-switch'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { NotificationBell } from '@/features/system/notifications/notification-bell'
import { cn } from '@/lib/utils'

interface AdminHeaderProps {
  readonly fixed?: boolean
  readonly children?: React.ReactNode
}

export function AdminHeader({ fixed = true, children }: AdminHeaderProps) {
  return (
    <div
      className={cn('bg-background/95 backdrop-blur-xs', fixed && 'sticky top-0 z-40 w-[inherit]')}
    >
      <Header fixed={false} className="border-border/70 border-b">
        <HeaderBreadcrumb />
        {children}
        <div className="ms-auto flex items-center gap-1.5 sm:gap-3">
          <Search />
          <div className="ms-1.5">
            <NotificationBell />
          </div>
          <LocaleSwitch />
          <ThemeSwitch />
          <div className="ms-1.5">
            <ProfileDropdown />
          </div>
        </div>
      </Header>
      <TabBar />
    </div>
  )
}
