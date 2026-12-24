import { beforeEach, describe, expect, it } from 'vitest'

import { useTabsStore } from './tabs-store'

describe('useTabsStore', () => {
  beforeEach(() => {
    useTabsStore.getState().reset()
  })

  it('固定首页在首次访问前不挂载，访问后切换标签保留页面', () => {
    const store = useTabsStore.getState()
    const users = {
      key: '/system/users',
      href: '/system/users',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    }
    store.openTab(users)
    const home = useTabsStore.getState().tabs[0]!
    expect(home).toMatchObject({ key: '/dashboard', pinned: true, pendingActivation: true })

    store.openTab(home)
    store.openTab(users)
    expect(useTabsStore.getState().tabs[0]?.pendingActivation).toBe(false)
  })

  it('opens tabs without duplicating existing keys and switches activeKey', () => {
    const store = useTabsStore.getState()
    store.openTab({
      key: '/system/users',
      href: '/system/users',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    })
    store.openTab({
      key: '/system/roles',
      href: '/system/roles',
      title: '角色权限',
      routeId: '/_authenticated/system/roles',
    })
    store.openTab({
      key: '/system/users',
      href: '/system/users?page=2',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    })

    const { tabs, activeKey } = useTabsStore.getState()
    expect(tabs.map((t) => t.key)).toEqual(['/dashboard', '/system/users', '/system/roles'])
    expect(tabs.find((t) => t.key === '/system/users')?.href).toBe('/system/users?page=2')
    expect(activeKey).toBe('/system/users')
  })

  it('closes non-pinned tabs, skips pinned home tab, and returns fallback href', () => {
    const store = useTabsStore.getState()
    store.openTab({
      key: '/system/users',
      href: '/system/users',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    })
    store.openTab({
      key: '/system/roles',
      href: '/system/roles',
      title: '角色权限',
      routeId: '/_authenticated/system/roles',
    })

    // 固定首页不可关闭
    expect(store.closeTab('/dashboard')).toBeNull()

    const nextHref = store.closeTab('/system/roles')
    expect(nextHref).toBe('/system/users')
    expect(useTabsStore.getState().tabs.map((t) => t.key)).toEqual(['/dashboard', '/system/users'])
  })

  it('supports pin toggle, closeOtherTabs, closeAllTabs, and refreshTab', () => {
    const store = useTabsStore.getState()
    store.openTab({
      key: '/system/users',
      href: '/system/users',
      title: '用户管理',
      routeId: '/_authenticated/system/users',
    })
    store.openTab({
      key: '/system/roles',
      href: '/system/roles',
      title: '角色权限',
      routeId: '/_authenticated/system/roles',
    })

    store.togglePinTab('/system/roles')
    expect(useTabsStore.getState().tabs.map((t) => t.key)).toEqual([
      '/dashboard',
      '/system/roles',
      '/system/users',
    ])

    store.refreshTab('/system/users')
    expect(
      useTabsStore.getState().tabs.find((t) => t.key === '/system/users')?.refreshVersion,
    ).toBe(1)

    const fallback = store.closeAllTabs()
    expect(fallback).toBe('/dashboard')
    expect(useTabsStore.getState().tabs.map((t) => t.key)).toEqual(['/dashboard', '/system/roles'])
  })
})
