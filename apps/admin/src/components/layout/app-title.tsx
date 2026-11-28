import { Logo } from '@/assets/logo'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { useSiteName } from '@/lib/startup-config'
import { Link } from '@tanstack/react-router'

export function AppTitle() {
  const { setOpenMobile } = useSidebar()
  const siteName = useSiteName()

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          size="lg"
          tooltip={siteName}
          className="gap-3"
          render={<Link to="/" preload={false} onClick={() => setOpenMobile(false)} />}
        >
          <Logo className="size-9" />
          <div className="grid flex-1 text-start text-sm leading-tight">
            <span className="truncate font-semibold">{siteName}</span>
            <span className="text-muted-foreground truncate text-xs">企业级全栈底座</span>
          </div>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
