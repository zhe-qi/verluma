import { type AdminAuthProfile } from '@/stores/auth-store'
import { type LinkProps } from '@tanstack/react-router'

import { type Permission } from '@verluma/contract/permissions'

/**
 * 侧边栏 / 用户菜单展示模型：从登录态 `AdminAuthProfile` 派生，
 * 避免布局层与 store 各自手抄用户展示字段。
 */
type User = Pick<AdminAuthProfile, 'name' | 'username' | 'avatarUrl'>

type Team = {
  name: string
  logo: React.ElementType
  plan: string
}

type BaseNavItem = {
  /** 目录节点可选稳定标识，未提供时回退至 url 或标题 */
  id?: string
  title: string
  badge?: string
  icon?: React.ElementType
  /** 导航项所需权限点（未配置表示所有登录用户可见） */
  permission?: Permission | readonly Permission[]
  permissionMode?: 'any' | 'all'
  /** 在服务端授权之外，额外限制为本地超级管理员。 */
  localSuperAdminOnly?: boolean
  /** 仅在非生产环境展示（如开发演示样板页） */
  devOnly?: boolean
}

type NavLink = BaseNavItem & {
  /** 与其他菜单共享路径前缀时仅精确匹配。 */
  exact?: boolean
  url: LinkProps['to'] | (string & {})
  items?: never
}

type NavCollapsible = BaseNavItem & {
  /** 支持递归多级子菜单（如 3 级菜单） */
  items: NavItem[]
  url?: never
}

type NavItem = NavCollapsible | NavLink

type NavGroup = {
  /** 稳定分组标识，不随语言切换变化 */
  id: string
  title: string
  /** 顶层模块图标，供双列菜单与水平菜单展示 */
  icon?: React.ElementType
  /** 权限及开发菜单过滤后，排在最后一个可见分组前。 */
  beforeLast?: boolean
  items: NavItem[]
}

type SidebarData = {
  user: User
  teams: Team[]
  navGroups: NavGroup[]
}

export type { SidebarData, NavGroup, NavItem, NavCollapsible, NavLink, User }
