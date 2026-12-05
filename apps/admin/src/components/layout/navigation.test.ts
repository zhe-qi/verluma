import { type AdminAuthProfile } from '@/stores/auth-store'
import { describe, expect, it } from 'vitest'

import {
  filterNavGroups,
  filterNavItems,
  findActiveNavTrail,
  findFirstNavLeaf,
  flattenNavLeaves,
  getNavItemKey,
  isNavCollapsible,
  isNavItemActive,
  normalizeNavPath,
  resolveNavBreadcrumbs,
} from './navigation'
import { type NavCollapsible, type NavGroup, type NavLink } from './types'

const home: NavLink = { title: '首页', url: '/' }
const users: NavLink = { title: '用户列表', url: '/system/users' }
const audit: NavLink = { title: '审计日志', url: '/system/audit-logs' }
const access: NavCollapsible = { title: '访问控制', items: [audit] }
const system: NavCollapsible = { title: '系统管理', items: [users, access] }
const empty: NavCollapsible = { title: '空目录', items: [] }
const overviewGroup: NavGroup = { id: 'overview', title: '总览', items: [home] }
const adminGroup: NavGroup = { id: 'admin', title: '管理后台', items: [system] }
const groups = [overviewGroup, adminGroup]

const user: AdminAuthProfile = {
  id: 'test-user',
  username: 'operator',
  name: '值班员',
  avatarUrl: null,
  departmentName: null,
  dataScope: 'SELF_ONLY',
  roles: [],
  permissions: ['user:read'],
  isSuperAdmin: false,
  mustChangePassword: false,
  twoFactorEnabled: false,
}

describe('导航项类型与标识', () => {
  it('按节点结构区分空目录和叶子链接', () => {
    expect(isNavCollapsible(empty)).toBe(true)
    expect(isNavCollapsible(users)).toBe(false)
  })

  it('优先使用显式标识，缺省时使用链接或目录标题与序号', () => {
    expect(getNavItemKey({ ...users, id: 'users' })).toBe('users')
    expect(getNavItemKey(users)).toBe('/system/users')
    expect(getNavItemKey(system)).toBe('dir:系统管理:0')
    expect(getNavItemKey(system, 2)).toBe('dir:系统管理:2')
  })
})

describe('导航路径归一化', () => {
  it.each([
    { label: '末尾斜杠', input: '/system/users/', expected: '/system/users' },
    { label: '查询参数', input: '/system/users?page=2', expected: '/system/users' },
    { label: '锚点', input: '/system/users#details', expected: '/system/users' },
    {
      label: '同时包含斜杠、查询参数和锚点',
      input: '/system/users/?page=2#details',
      expected: '/system/users',
    },
    { label: '根路径', input: '/', expected: '/' },
    { label: '带查询参数的根路径', input: '/?page=2#details', expected: '/' },
    { label: '空路径', input: '', expected: '/' },
    { label: '仅带锚点', input: '#details', expected: '/' },
  ])('处理$label', ({ input, expected }) => {
    expect(normalizeNavPath(input)).toBe(expected)
  })
})

describe('导航项激活状态', () => {
  it('精确命中二级叶子并激活父目录', () => {
    expect(isNavItemActive('/system/users', users)).toBe(true)
    expect(isNavItemActive('/system/users', system)).toBe(true)
    expect(isNavItemActive('/system/users', access)).toBe(false)
  })

  it('忽略查询参数和锚点，三级叶子命中后逐层激活祖先', () => {
    const href = '/system/audit-logs/?page=2#details'
    expect(isNavItemActive(href, audit)).toBe(true)
    expect(isNavItemActive(href, access)).toBe(true)
    expect(isNavItemActive(href, system)).toBe(true)
    expect(isNavItemActive(href, users)).toBe(false)
  })

  it('主导航沿目录递归匹配路径段前缀', () => {
    expect(isNavItemActive('/system/audit-logs/123', system)).toBe(false)
    expect(isNavItemActive('/system/audit-logs/123?tab=events', system, true)).toBe(true)
    expect(isNavItemActive('/system/audit-logs-archive', system, true)).toBe(false)
  })

  it('根路径支持精确命中，访问子路径时首页保持未激活', () => {
    expect(isNavItemActive('/?tab=overview', home, true)).toBe(true)
    expect(isNavItemActive('/system/users', home, true)).toBe(false)
    expect(isNavItemActive('/system/users', empty, true)).toBe(false)
  })
})

describe('按权限和环境过滤导航', () => {
  const readableUsers: NavLink = { ...users, permission: 'user:read' }
  const restrictedAudit: NavLink = { ...audit, permission: 'role:write' }
  const anyPermission: NavLink = {
    title: '成员概览',
    url: '/system/member-overview',
    permission: ['role:write', 'user:read'],
  }
  const restrictedDirectory: NavCollapsible = {
    title: '角色管理',
    permission: 'role:write',
    items: [readableUsers],
  }
  const devLink: NavLink = { title: '演示页面', url: '/example', devOnly: true }
  const devDirectory: NavCollapsible = { title: '开发工具', items: [home], devOnly: true }
  const partiallyVisible: NavCollapsible = {
    ...system,
    items: [
      readableUsers,
      { ...access, items: [anyPermission, restrictedAudit] },
      restrictedDirectory,
    ],
  }

  it('递归保留已授权子项，多权限命中任一项即可展示', () => {
    expect(filterNavItems([home, partiallyVisible], user, true)).toEqual([
      home,
      { ...system, items: [readableUsers, { ...access, items: [anyPermission] }] },
    ])
  })

  it('超管也按服务端授权列表投影菜单', () => {
    const superAdmin: AdminAuthProfile = { ...user, isSuperAdmin: true }
    expect(filterNavItems([readableUsers, restrictedAudit], superAdmin, true)).toEqual([
      readableUsers,
    ])
    expect(
      filterNavItems(
        [readableUsers, restrictedAudit],
        { ...superAdmin, permissions: ['role:write'] },
        true,
      ),
    ).toEqual([restrictedAudit])
  })

  it('未登录时隐藏所有菜单和分组', () => {
    expect(filterNavItems([home, partiallyVisible], null, false)).toEqual([])
    expect(filterNavGroups(groups, null, false)).toEqual([])
  })

  it('生产环境裁剪开发专用链接和目录，开发环境保留', () => {
    const items = [home, devLink, devDirectory]
    expect(filterNavItems(items, user, true)).toEqual([home])
    expect(filterNavItems(items, user, false)).toEqual(items)
  })

  it('递归隐藏子项全部被裁剪的目录，并移除空分组', () => {
    const hiddenGroup: NavGroup = {
      ...adminGroup,
      items: [{ ...system, items: [{ ...access, items: [devLink, restrictedAudit] }] }],
    }
    const visibleGroup: NavGroup = { ...overviewGroup, items: [home, restrictedAudit] }

    expect(filterNavItems(hiddenGroup.items, user, true)).toEqual([])
    expect(
      filterNavGroups(
        [hiddenGroup, visibleGroup, { id: 'empty', title: '空分组', items: [] }],
        user,
        true,
      ),
    ).toEqual([overviewGroup])
  })
})

describe('导航路径与叶子查找', () => {
  it('返回二级菜单命中的分组和完整节点链', () => {
    expect(findActiveNavTrail(groups, '/system/users')).toEqual({
      group: adminGroup,
      items: [system, users],
    })
  })

  it('归一化三级菜单路径并返回完整祖先链', () => {
    expect(findActiveNavTrail(groups, '/system/audit-logs/?page=2#details')).toEqual({
      group: adminGroup,
      items: [system, access, audit],
    })
  })

  it('未找到精确叶子时返回空值', () => {
    expect(findActiveNavTrail(groups, '/system/audit-logs/123')).toBeNull()
  })

  it('按深度优先查找首个叶子并跳过空目录', () => {
    expect(findFirstNavLeaf([empty, { ...system, items: [access] }, home])).toBe(audit)
    expect(findFirstNavLeaf([home, system])).toBe(home)
  })

  it('没有叶子时返回空值', () => {
    expect(findFirstNavLeaf([{ ...system, items: [empty] }])).toBeNull()
    expect(findFirstNavLeaf([])).toBeNull()
  })

  it('按深度优先展开叶子并保留分组和各级目录', () => {
    expect(flattenNavLeaves(groups)).toEqual([
      { group: overviewGroup, parents: [], leaf: home },
      { group: adminGroup, parents: [system], leaf: users },
      { group: adminGroup, parents: [system, access], leaf: audit },
    ])
  })
})

describe('导航面包屑解析', () => {
  it('二级菜单依次显示分组、目录和叶子链接', () => {
    expect(resolveNavBreadcrumbs(groups, '/system/users', '备用标题')).toEqual([
      { title: '管理后台' },
      { title: '系统管理' },
      { title: '用户列表', url: '/system/users' },
    ])
  })

  it('三级菜单保留所有中间目录', () => {
    expect(resolveNavBreadcrumbs(groups, '/system/audit-logs', '备用标题')).toEqual([
      { title: '管理后台' },
      { title: '系统管理' },
      { title: '访问控制' },
      { title: '审计日志', url: '/system/audit-logs' },
    ])
  })

  it('末两级同名时合并并保留叶子链接', () => {
    const sameTitleGroup: NavGroup = {
      ...adminGroup,
      items: [{ ...system, items: [{ ...access, title: audit.title }] }],
    }

    expect(resolveNavBreadcrumbs([sameTitleGroup], '/system/audit-logs', '备用标题')).toEqual([
      { title: '管理后台' },
      { title: '系统管理' },
      { title: '审计日志', url: '/system/audit-logs' },
    ])
  })

  it('未命中导航时回退到调用方提供的标题', () => {
    expect(resolveNavBreadcrumbs(groups, '/system/unknown', '未知页面')).toEqual([
      { title: '未知页面' },
    ])
  })
})
