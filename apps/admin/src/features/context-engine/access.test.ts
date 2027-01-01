import { getTabRouteId } from '@/app/routing/route-chunks'
import { resolveTabMeta } from '@/app/routing/route-tabs'
import { sidebarData } from '@/components/layout/data/sidebar-data'
import {
  filterNavGroups,
  findActiveNavTrail,
  isNavItemActive,
  resolveNavBreadcrumbs,
} from '@/components/layout/navigation'
import * as storage from '@/lib/storage'
import { Route as library } from '@/routes/_authenticated/context-engine'
import { Route as assessment } from '@/routes/_authenticated/context-engine_.assessment'
import { Route as compare } from '@/routes/_authenticated/context-engine_.compare'
import { Route as evaluation } from '@/routes/_authenticated/context-engine_.evaluation'
import { Route as history } from '@/routes/_authenticated/context-engine_.history'
import { Route as search } from '@/routes/_authenticated/context-engine_.search'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { isRedirect } from '@tanstack/react-router'
import { expect, it, onTestFinished, vi } from 'vitest'

const pages = [
  [library, '/context-engine', '知识库'],
  [search, '/context-engine/search', '检索测试'],
  [assessment, '/context-engine/assessment', '任务核验'],
  [compare, '/context-engine/compare', '策略对比'],
  [evaluation, '/context-engine/evaluation', '质量评估'],
] as const

it('各页独立注册标签、面包屑，离开标签即卸载', () => {
  for (const [route, path, title] of pages) {
    const parent = route.options.staticData?.standalonePage
    const group = findActiveNavTrail(sidebarData.navGroups, parent?.parentPath ?? path)?.group
    expect(group?.items.map((item) => item.title)).toEqual(['知识库', '检索测试', '质量评估'])
    const hidden = route === assessment || route === compare
    expect(parent?.parentPath).toBe(hidden ? '/context-engine/search' : undefined)
    expect(parent?.title()).toBe(hidden ? title : undefined)
    expect(
      group?.items
        .filter((item) => isNavItemActive(parent?.parentPath ?? path, item, true))
        .map((item) => item.title),
    ).toEqual([parent ? '检索测试' : title])
    expect(route.options.staticData?.activeOnly).toBe(true)
    expect(route.options.loader).toBeUndefined()
    expect(getTabRouteId(path)).toBe('/_authenticated' + path.replace('engine/', 'engine_/'))
    expect(resolveTabMeta(path).title).toBe(title)
    expect(resolveNavBreadcrumbs(sidebarData.navGroups, parent?.parentPath ?? path, '')).toEqual([
      { title: '上下文引擎' },
      { title: parent ? '检索测试' : title, url: parent?.parentPath ?? path },
    ])
  }
})

it('菜单和直达按页面权限同步裁剪，只读旧入口跳转检索', () => {
  const { auth } = useAuthStore.getState()
  const initialTabs = useTabsStore.getState()
  const cached = vi.spyOn(storage, 'getStoredValue').mockImplementation((key) =>
    key === 'admin_tab_cache'
      ? JSON.stringify({
          userId: 'admin',
          tabs: ['assessment', 'compare', 'history'].map((page) => ({
            href: '/context-engine/' + page,
            pinned: false,
          })),
        })
      : undefined,
  )
  onTestFinished(() => {
    cached.mockRestore()
    useTabsStore.setState(initialTabs)
  })
  onTestFinished(() => useAuthStore.setState({ auth }))
  for (const permissions of [
    [],
    ['context:read'],
    ['context:write'],
    ['context:read', 'context:write'],
  ] as const) {
    const user: AdminAuthProfile = {
      id: 'admin',
      name: '管理员',
      username: null,
      isSuperAdmin: true,
      permissions: ['user:read', 'audit:read', ...permissions],
      roles: [],
      departmentName: null,
      avatarUrl: null,
      mustChangePassword: false,
      twoFactorEnabled: false,
    }
    useAuthStore.setState({ auth: { ...auth, user } })
    const read = user.permissions.includes('context:read')
    const write = user.permissions.includes('context:write')
    useTabsStore.setState({ cacheEnabled: true })
    useTabsStore.getState().restore('/context-engine/search')
    expect(
      useTabsStore
        .getState()
        .tabs.slice(1)
        .map((t) => [t.title, t.activeOnly]),
    ).toEqual([
      ...(read ? [['任务核验', true]] : []),
      ...(read && write ? [['策略对比', true]] : []),
    ])
    for (const prod of [true, false]) {
      const groups = filterNavGroups(sidebarData.navGroups, user, prod)
      expect(groups.findIndex((group) => group.id === 'context-engine')).toBe(
        read || write ? groups.length - 2 : -1,
      )
      expect(getTabRouteId('/context-engine/history')).toBeUndefined()
      for (const [route, path] of [...pages, [history, '/context-engine/history'] as const]) {
        const allowed = route === library ? write : route === compare ? read && write : read
        expect(Boolean(findActiveNavTrail(groups, path))).toBe(
          allowed && route !== history && route !== assessment && route !== compare,
        )
        const guard = route.options.beforeLoad
        if (!guard) {
          throw new Error('页面缺少路由守卫')
        }
        let target
        try {
          Reflect.apply(guard, undefined, [{}])
        } catch (error) {
          if (!isRedirect(error)) {
            throw error
          }
          target = error.options.to
        }
        expect(target).toBe(
          allowed
            ? route === history
              ? '/context-engine/search'
              : undefined
            : route === library && read
              ? '/context-engine/search'
              : '/403',
        )
      }
    }
  }
})
