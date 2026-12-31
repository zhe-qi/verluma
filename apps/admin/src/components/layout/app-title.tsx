import { preloadRouteChunk } from '@/app/routing/route-chunks'
import { SidebarLogo } from '@/assets/logo'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { useSiteName } from '@/lib/startup-config'
import { m } from '@/paraglide/messages.js'
import { Link } from '@tanstack/react-router'

export function AppTitle() {
  const { setOpenMobile } = useSidebar()
  const { brandStyle } = useLayout()
  const siteName = useSiteName()

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          size="lg"
          tooltip={siteName}
          aria-label={siteName}
          className="h-14 gap-2.5 group-data-[collapsible=icon]:justify-center hover:bg-transparent"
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
          <SidebarLogo />
          <div className="grid min-w-0 gap-0.5 text-start group-data-[collapsible=icon]:hidden">
            <span className="truncate text-[17px] leading-5 font-semibold tracking-tight">
              {siteName}
            </span>
            {brandStyle === 'double' ? (
              <span className="text-sidebar-foreground/65 truncate text-xs leading-4">
                {m.app_tagline()}
              </span>
            ) : null}
          </div>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
