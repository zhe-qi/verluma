import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarRail,
  SidebarSeparator,
  useSidebar,
} from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { displayUserName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useEffect, useState } from 'react'

import { AppTitle } from './app-title'
import { NavGroup, NavMenuItems } from './nav-group'
import { NavUser } from './nav-user'
import { type User } from './types'
import { useNavigation } from './use-navigation'

interface AppSidebarProps {
  /** full: 全量分组菜单；sub: 仅展示当前顶栏激活分组的子菜单；mobile-only: 桌面端不渲染，仅提供移动端抽屉 */
  readonly mode?: 'full' | 'sub' | 'mobile-only'
  /** 是否在顶部展示品牌 Logo 与底部账号卡片（左侧通顶布局为 true；顶部通顶布局为 false） */
  readonly showBrand?: boolean
  /** 桌面端侧栏顶部偏移（通顶顶栏布局传入顶栏高度 CSS 变量） */
  readonly topOffset?: string
}

export function AppSidebar({
  mode = 'full',
  showBrand = true,
  topOffset = '0px',
}: AppSidebarProps) {
  const { collapsible, variant, navMode, sidebarTheme } = useLayout()
  const { isMobile, state } = useSidebar()
  const currentUser = useAuthStore((state) => state.auth.user)
  const { href, visibleGroups, activeGroup } = useNavigation()

  const navUser: User = {
    name: currentUser ? displayUserName(currentUser) : m.common_loading(),
    username: currentUser?.username ?? null,
    avatarUrl: currentUser?.avatarUrl ?? '',
  }

  const activeGroupId = activeGroup?.id ?? null
  const groupIdsKey = visibleGroups.map((group) => group.id).join('|')
  const [openGroups, setOpenGroups] = useState<string[]>(() => {
    if (navMode === 'multiple') {
      return visibleGroups.map((group) => group.id)
    }
    return activeGroupId ? [activeGroupId] : []
  })

  useEffect(() => {
    if (navMode === 'multiple') {
      setOpenGroups(visibleGroups.map((group) => group.id))
    }
  }, [navMode, groupIdsKey])

  useEffect(() => {
    if (navMode === 'accordion' && activeGroupId) {
      setOpenGroups([activeGroupId])
    }
  }, [navMode, activeGroupId])

  function handleGroupOpenChange(groupId: string, open: boolean) {
    setOpenGroups((previous) => {
      if (!open) {
        return previous.filter((id) => id !== groupId)
      }
      if (navMode === 'accordion') {
        return [groupId]
      }
      return previous.includes(groupId) ? previous : [...previous, groupId]
    })
  }

  // 移动端无论何种 PC 布局，始终展示完整品牌头 + 全量分组 + 底部用户区
  const renderFullGroups = isMobile || mode !== 'sub'
  const showHeaderAndFooter = isMobile || showBrand
  const isIconCollapsed = state === 'collapsed' && !isMobile

  return (
    <Sidebar
      collapsible={collapsible}
      variant={variant}
      sidebarTheme={sidebarTheme}
      topOffset={topOffset}
      mobileOnly={mode === 'mobile-only'}
    >
      {showHeaderAndFooter ? (
        <>
          <SidebarHeader className="pb-1 group-data-[variant=inset]:pt-0">
            <AppTitle />
          </SidebarHeader>
          <SidebarSeparator />
        </>
      ) : null}

      <SidebarContent>
        {renderFullGroups ? (
          visibleGroups.map((group) => (
            <NavGroup
              key={group.id}
              {...group}
              href={href}
              open={openGroups.includes(group.id)}
              onOpenChange={(open) => handleGroupOpenChange(group.id, open)}
            />
          ))
        ) : activeGroup ? (
          <SidebarGroup className="py-2">
            <SidebarGroupLabel className="text-sidebar-foreground/65 h-8 text-xs font-medium tracking-wide">
              <span className="truncate">{activeGroup.title}</span>
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <NavMenuItems
                items={activeGroup.items}
                href={href}
                isIconCollapsed={isIconCollapsed}
                indentTopLevel={false}
              />
            </SidebarGroupContent>
          </SidebarGroup>
        ) : null}
      </SidebarContent>

      {showHeaderAndFooter ? (
        <>
          <SidebarSeparator />
          <SidebarFooter>
            <NavUser user={navUser} />
          </SidebarFooter>
        </>
      ) : null}
      <SidebarRail />
    </Sidebar>
  )
}
