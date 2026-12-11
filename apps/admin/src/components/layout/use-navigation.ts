import { useAuthStore } from '@/stores/auth-store'
import { useLocation, useMatches } from '@tanstack/react-router'

import { sidebarData } from './data/sidebar-data'
import {
  filterNavGroups,
  findActiveNavTrail,
  flattenNavLeaves,
  type ActiveNavTrail,
  type FlattenedNavLeaf,
} from './navigation'
import { type NavGroup } from './types'

export interface NavigationSnapshot {
  readonly href: string
  readonly pathname: string
  readonly visibleGroups: readonly NavGroup[]
  readonly activeTrail: ActiveNavTrail | null
  readonly activeGroup: NavGroup | null
  readonly visibleLeaves: readonly FlattenedNavLeaf[]
}

/**
 * 后台统一导航视图 Hook：收敛权限裁剪、当前激活链与可见叶节点，
 * 供垂直侧栏、水平顶栏、双列菜单、混合布局与命令面板共享同一真相。
 */
export function useNavigation(): NavigationSnapshot {
  const currentUser = useAuthStore((state) => state.auth.user)
  const { href, pathname } = useLocation({
    select: (location) => ({ href: location.href, pathname: location.pathname }),
  })

  const parentPath = useMatches({
    select: (matches) => matches.at(-1)?.staticData.standalonePage?.parentPath,
  })
  const visibleGroups = filterNavGroups(sidebarData.navGroups, currentUser, import.meta.env.PROD)
  const activeTrail = findActiveNavTrail(visibleGroups, parentPath ?? pathname)
  const activeGroup = activeTrail?.group ?? visibleGroups.at(0) ?? null
  const visibleLeaves = flattenNavLeaves(visibleGroups)

  return {
    href: parentPath ?? href,
    pathname,
    visibleGroups,
    activeTrail,
    activeGroup,
    visibleLeaves,
  }
}
