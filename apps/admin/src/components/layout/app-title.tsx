import { preloadRouteChunk } from '@/app/routing/route-chunks'
import { Logo } from '@/assets/logo'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { useSiteName } from '@/lib/startup-config'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Link } from '@tanstack/react-router'

export function AppTitle() {
  const { setOpenMobile } = useSidebar()
  const { brandStyle } = useLayout()
  const siteName = useSiteName()

  return (
    <SidebarMenu>
      <SidebarMenuItem
        className={cn(
          'rounded-xl group-data-[collapsible=icon]:rounded-lg',
          brandStyle === 'card' &&
            'bg-white/45 shadow-[0_1px_2px_rgb(0_0_0/0.03)] inset-ring inset-ring-sidebar-border/35 dark:bg-white/3 [[data-sidebar-theme=dark]_&]:bg-white/3',
        )}
      >
        <SidebarMenuButton
          size="lg"
          tooltip={siteName}
          className="h-14 gap-3 rounded-[inherit]"
          render={
            <Link
              to="/"
              preload={false}
              onPointerEnter={() => preloadRouteChunk('/')}
              onFocus={() => preloadRouteChunk('/')}
              onClick={() => setOpenMobile(false)}
            />
          }
        >
          <Logo className="size-9 group-data-[collapsible=icon]:size-8" />
          <div className="grid min-w-0 flex-1 text-start text-sm leading-tight">
            <span className="truncate font-semibold">{siteName}</span>
            <span className="text-muted-foreground truncate text-xs">{m.app_tagline()}</span>
          </div>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
