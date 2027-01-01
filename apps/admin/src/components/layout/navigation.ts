import { evaluateUserPermission } from '@/components/can'
import { isLocalSuperAdmin, type AdminAuthProfile } from '@/stores/auth-store'

import { type NavCollapsible, type NavGroup, type NavItem, type NavLink } from './types'

export interface ActiveNavTrail {
  readonly group: NavGroup
  /** 从分组下首层节点到命中的叶子节点的完整路径 */
  readonly items: readonly NavItem[]
}

export interface FlattenedNavLeaf {
  readonly group: NavGroup
  readonly parents: readonly NavCollapsible[]
  readonly leaf: NavLink
}

export interface NavCrumb {
  readonly title: string
  readonly url?: NavLink['url']
}

export function isNavCollapsible(item: NavItem): item is NavCollapsible {
  return Array.isArray(item.items)
}

export function getNavItemKey(item: NavItem, index = 0): string {
  if (item.id) {
    return item.id
  }
  if (!isNavCollapsible(item)) {
    return String(item.url)
  }
  return `dir:${item.title}:${index}`
}

export function normalizeNavPath(hrefOrPathname: string): string {
  const withoutHash = hrefOrPathname.split('#')[0] ?? ''
  const pathname = withoutHash.split('?')[0] ?? ''
  if (!pathname || pathname === '/') {
    return '/'
  }
  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

/**
 * 递归判断导航节点是否命中当前路径；支持任意深度的 2/3+ 级菜单树。
 */
export function isNavItemActive(href: string, item: NavItem, mainNav = false): boolean {
  const normalizedHref = normalizeNavPath(href)
  if (isNavCollapsible(item)) {
    return item.items.some((child) => isNavItemActive(normalizedHref, child, mainNav))
  }
  const itemPath = normalizeNavPath(String(item.url))
  if (normalizedHref === itemPath || href === item.url) {
    return true
  }
  if (!mainNav || item.exact || itemPath === '/') {
    return false
  }
  return normalizedHref.startsWith(`${itemPath}/`)
}

/**
 * 递归按用户权限投影与环境开关裁剪菜单项，空目录自动移除。
 */
export function filterNavItems(
  items: readonly NavItem[],
  user: AdminAuthProfile | null,
  isProd: boolean,
): NavItem[] {
  const result: NavItem[] = []
  for (const item of items) {
    if (item.devOnly && isProd) {
      continue
    }
    if (item.localSuperAdminOnly && !isLocalSuperAdmin(user)) {
      continue
    }
    if (!evaluateUserPermission(user, item.permission, item.permissionMode)) {
      continue
    }
    if (isNavCollapsible(item)) {
      const visibleChildren = filterNavItems(item.items, user, isProd)
      if (visibleChildren.length > 0) {
        result.push({ ...item, items: visibleChildren })
      }
      continue
    }
    result.push(item)
  }
  return result
}

/**
 * 按当前登录用户裁剪顶层分组；没有任何可见子项的分组自动隐藏。
 */
export function filterNavGroups(
  groups: readonly NavGroup[],
  user: AdminAuthProfile | null,
  isProd: boolean,
): NavGroup[] {
  const visible = groups
    .map((group) => ({
      ...group,
      items: filterNavItems(group.items, user, isProd),
    }))
    .filter((group) => group.items.length > 0)
  const index = visible.findIndex((group) => group.beforeLast)
  // 保留工作台的首位，开发示例与运维菜单可能都不可见。
  if (visible.length > 2 && index >= 0 && index !== visible.length - 2) {
    const moved = visible.splice(index, 1)
    visible.splice(-1, 0, ...moved)
  }
  return visible
}

function findItemTrail(items: readonly NavItem[], pathname: string): NavItem[] | null {
  for (const item of items) {
    if (!isNavCollapsible(item)) {
      if (normalizeNavPath(String(item.url)) === pathname) {
        return [item]
      }
      continue
    }
    const childTrail = findItemTrail(item.items, pathname)
    if (childTrail) {
      return [item, ...childTrail]
    }
  }
  return null
}

/**
 * 解析当前路径在菜单树中的完整命中链（顶层分组 -> 中间目录 -> 叶子页）。
 */
export function findActiveNavTrail(
  groups: readonly NavGroup[],
  pathname: string,
): ActiveNavTrail | null {
  const key = normalizeNavPath(pathname)
  for (const group of groups) {
    const items = findItemTrail(group.items, key)
    if (items) {
      return { group, items }
    }
  }
  return null
}

/**
 * 返回节点列表中的第一个可访问叶子链接（用于切换顶层模块时自动落地）。
 */
export function findFirstNavLeaf(items: readonly NavItem[]): NavLink | null {
  for (const item of items) {
    if (!isNavCollapsible(item)) {
      return item
    }
    const nested = findFirstNavLeaf(item.items)
    if (nested) {
      return nested
    }
  }
  return null
}

function collectLeaves(
  group: NavGroup,
  items: readonly NavItem[],
  parents: readonly NavCollapsible[],
  target: FlattenedNavLeaf[],
) {
  for (const item of items) {
    if (isNavCollapsible(item)) {
      collectLeaves(group, item.items, [...parents, item], target)
    } else {
      target.push({ group, parents, leaf: item })
    }
  }
}

/**
 * 扁平化全部叶子菜单项（保留所属分组与父级目录链），供路由标签元数据与命令面板复用。
 */
export function flattenNavLeaves(groups: readonly NavGroup[]): FlattenedNavLeaf[] {
  const leaves: FlattenedNavLeaf[] = []
  for (const group of groups) {
    collectLeaves(group, group.items, [], leaves)
  }
  return leaves
}

/**
 * 将当前路径解析为多级面包屑；当末两级同名时自动去重。
 */
export function resolveNavBreadcrumbs(
  groups: readonly NavGroup[],
  pathname: string,
  fallbackTitle: string,
): readonly NavCrumb[] {
  const trail = findActiveNavTrail(groups, pathname)
  if (!trail) {
    return [{ title: fallbackTitle }]
  }
  const crumbs: NavCrumb[] = [{ title: trail.group.title }]
  for (const node of trail.items) {
    crumbs.push({
      title: node.title,
      url: isNavCollapsible(node) ? undefined : node.url,
    })
  }
  if (crumbs.length > 1 && crumbs.at(-2)?.title === crumbs.at(-1)?.title) {
    crumbs.splice(crumbs.length - 2, 1)
  }
  return crumbs
}
