import { evaluateUserPermission } from '@/components/can'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarRail,
  SidebarSeparator,
} from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { displayUserName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useState } from 'react'

import { AppTitle } from './app-title'
import { sidebarData } from './data/sidebar-data'
import { checkIsActive, NavGroup } from './nav-group'
import { NavUser } from './nav-user'
import { type User } from './types'

export function AppSidebar() {
  const { collapsible, variant, navMode } = useLayout()
  const currentUser = useAuthStore((state) => state.auth.user)

  const navUser: User = {
    name: currentUser ? displayUserName(currentUser) : m.common_loading(),
    username: currentUser?.username ?? null,
    avatarUrl: currentUser?.avatarUrl ?? '',
  }

  // ADR 0004：侧边栏菜单按当前用户权限投影与环境开关动态裁剪，空分组自动隐藏
  const visibleGroups = sidebarData.navGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => {
        if (item.devOnly && import.meta.env.PROD) {
          return false
        }
        return evaluateUserPermission(currentUser, item.permission)
      }),
    }))
    .filter((group) => group.items.length > 0)

  // 分组展开方式：手风琴仅保留一个展开分组；多组模式允许同时展开
  const href = useLocation({ select: (location) => location.href })
  const activeGroupTitle =
    visibleGroups.find((group) => group.items.some((item) => checkIsActive(href, item, true)))
      ?.title ?? null
  const groupTitlesKey = visibleGroups.map((group) => group.title).join('|')
  const [openGroups, setOpenGroups] = useState<string[]>(() => {
    if (navMode === 'multiple') {
      return visibleGroups.map((group) => group.title)
    }
    return activeGroupTitle ? [activeGroupTitle] : []
  })

  useEffect(() => {
    if (navMode === 'multiple') {
      setOpenGroups(visibleGroups.map((group) => group.title))
    }
  }, [navMode, groupTitlesKey])

  useEffect(() => {
    if (navMode === 'accordion' && activeGroupTitle) {
      setOpenGroups([activeGroupTitle])
    }
  }, [navMode, activeGroupTitle])

  function handleGroupOpenChange(title: string, open: boolean) {
    setOpenGroups((previous) => {
      if (!open) {
        return previous.filter((groupTitle) => groupTitle !== title)
      }
      if (navMode === 'accordion') {
        return [title]
      }
      return previous.includes(title) ? previous : [...previous, title]
    })
  }

  return (
    <Sidebar collapsible={collapsible} variant={variant}>
      <SidebarHeader className="pb-1">
        <AppTitle />
      </SidebarHeader>
      <SidebarSeparator />
      <SidebarContent>
        {visibleGroups.map((props) => (
          <NavGroup
            key={props.title}
            {...props}
            open={openGroups.includes(props.title)}
            onOpenChange={(open) => handleGroupOpenChange(props.title, open)}
          />
        ))}
      </SidebarContent>
      <SidebarSeparator />
      <SidebarFooter>
        <NavUser user={navUser} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
