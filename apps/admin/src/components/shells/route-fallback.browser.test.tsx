import '@/styles/index.css'

import { DataTable } from '@/components/data-table'
import { ListPageShell, toPaginationState } from '@/components/shells/list-page-shell'
import { RouteFallback } from '@/components/shells/route-fallback'
import { LayoutProvider } from '@/context/layout-provider'
import { getRouteProgressPending } from '@/lib/route-progress'
import { adminTableFeatures, useTable, type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test } from 'vitest'
import { page } from 'vitest/browser'

import { type AuthMeOutput, type Permission } from '@verluma/contract'

function makeProfile(permissions: readonly Permission[]): AuthMeOutput {
  return {
    user: {
      id: '01900000-0000-7000-8000-000000000001',
      username: 'tester',
      name: '测试员',
      avatarUrl: null,
      email: 'tester@example.com',
      status: 'active',
      mustChangePassword: false,
      twoFactorEnabled: false,
      createdAt: '2026-11-25T00:00:00Z',
    },
    department: null,
    dataScope: 'ALL',
    roles: ['tester'],
    permissions: [...permissions],
    isSuperAdmin: false,
  }
}

function render(ui: ReactNode, scrollMode: 'card' | 'page' = 'card') {
  window.localStorage.setItem('layout_table_scroll', scrollMode)
  const container = document.createElement('div')
  container.className = 'flex h-svh flex-col'
  document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => {
    root.unmount()
    container.remove()
    window.localStorage.removeItem('layout_table_scroll')
    useAuthStore.getState().auth.reset()
  })
  root.render(<LayoutProvider>{ui}</LayoutProvider>)
  return container
}

test('用户页路由兜底按权限隐藏按钮与勾选列，并在卡片铺满模式下直接撑满带分页占位栏', async () => {
  useAuthStore.getState().auth.setProfile(makeProfile(['user:read']))
  const container = render(
    <RouteFallback routeId="/_authenticated/system/users" href="/system/users" />,
  )

  // 真实表头立即可见
  await expect
    .element(page.getByRole('columnheader', { name: m.users_col_identity() }))
    .toBeVisible()
  await expect
    .element(page.getByRole('columnheader', { name: m.users_col_actions() }))
    .toBeVisible()
  expect(container.querySelector('main')?.getAttribute('data-layout')).toBe('fixed')
  // 无写权限时提前隐藏全选列与写操作按钮
  expect(container.querySelector('[role="checkbox"]')).toBeNull()
  expect(container.textContent).not.toContain(m.users_create())
  expect(container.textContent).not.toContain(m.users_batch_import())
  // 卡片铺满模式下底部分页占位栏固定可见
  expect(container.textContent).toContain(m.list_pagination_total({ total: '—' }))
})

test('用户页路由兜底展示有权使用的操作与一致的按钮间距', async () => {
  useAuthStore
    .getState()
    .auth.setProfile(makeProfile(['user:read', 'user:write', 'import:create', 'export:create']))
  const container = render(
    <RouteFallback routeId="/_authenticated/system/users" href="/system/users" />,
  )

  await expect
    .element(page.getByRole('columnheader', { name: m.users_col_identity() }))
    .toBeVisible()
  expect(container.querySelector('[role="checkbox"]')).not.toBeNull()
  expect(container.textContent).toContain(m.users_create())
  expect(container.textContent).toContain(m.users_batch_import())
  const controls = container.querySelectorAll(
    '[data-slot="responsive-list-toolbar"] :is(input, button)',
  )
  expect(controls[0]?.getAttribute('aria-label')).toBe(m.users_search_placeholder())
  expect(controls[1]?.getAttribute('aria-label')).toBe(m.users_all_status())
  expect(Array.from(controls, (control) => control.getBoundingClientRect().height)).toEqual(
    Array(8).fill(36),
  )
  const rect = (label: string) =>
    Array.from(controls)
      .find((control) => control.textContent.trim() === label)!
      .getBoundingClientRect()
  const importButton = rect(m.users_batch_import())
  const exportButton = rect(m.transfer_export_button())
  const createButton = rect(m.users_create())
  const actionGap = exportButton.left - importButton.right
  expect(actionGap).toBeGreaterThan(0)
  expect(createButton.left - exportButton.right).toBeCloseTo(actionGap)
})

test('部门页无分页时在卡片铺满模式下不展示底部分页占位栏，且页面滚动模式切换为 auto', async () => {
  useAuthStore.getState().auth.setProfile(makeProfile(['department:read']))
  const cardContainer = render(
    <RouteFallback routeId="/_authenticated/system/departments" href="/system/departments" />,
    'card',
  )
  await expect
    .element(page.getByRole('columnheader', { name: m.departments_col_name() }))
    .toBeVisible()
  expect(cardContainer.querySelector('main')?.getAttribute('data-layout')).toBe('fixed')
  expect(cardContainer.textContent).not.toContain(m.list_pagination_total({ total: '—' }))

  const pageContainer = render(
    <RouteFallback routeId="/_authenticated/system/users" href="/system/users" />,
    'page',
  )
  await expect
    .element(page.getByRole('columnheader', { name: m.users_col_identity() }))
    .toBeVisible()
  expect(pageContainer.querySelector('main')?.getAttribute('data-layout')).toBe('auto')
  expect(pageContainer.textContent).not.toContain(m.list_pagination_total({ total: '—' }))
})

test('仅有导入读权限时任务中心默认呈现导入表壳', async () => {
  useAuthStore.getState().auth.setProfile(makeProfile(['import:read', 'import:create']))
  const container = render(
    <RouteFallback routeId="/_authenticated/system/exports" href="/system/exports" />,
  )
  await expect
    .element(page.getByRole('columnheader', { name: m.imports_col_filename() }))
    .toBeVisible()
  expect(container.textContent).not.toContain(m.exports_tab_exports())
  const controls = Array.from(
    container.querySelectorAll(
      '[data-slot="list-toolbar"] :is([role="tablist"], [data-slot="list-filter-placeholder"], [data-slot="button"])',
    ),
  )
  for (const width of [1024, 390]) {
    container.style.width = `${width}px`
    expect(controls.map((control) => control.getBoundingClientRect().height)).toEqual(
      Array(5).fill(36),
    )
    expect(controls.at(-1)?.getBoundingClientRect().width).toBe(36)
  }
})

interface DemoRow {
  readonly id: string
  readonly name: string
}

const DEMO_COLUMNS: AdminColumnDef<DemoRow>[] = [
  { accessorKey: 'name', header: '名称', meta: { className: 'min-w-40' } },
]

function LoadingTableHarness() {
  const [loading, setLoading] = useState(true)
  const items: DemoRow[] = loading ? [] : [{ id: '1', name: '张三' }]
  const table = useTable({ features: adminTableFeatures, data: items, columns: DEMO_COLUMNS })

  return (
    <ListPageShell
      actions={
        <button type="button" onClick={() => setLoading(false)}>
          完成加载
        </button>
      }
      isLoading={loading}
      isEmpty={!loading && items.length === 0}
      pagination={toPaginationState(
        loading ? undefined : { pageSize: 20, total: 1 },
        1,
        () => {},
        () => {},
      )}
    >
      <DataTable table={table} />
    </ListPageShell>
  )
}

test('ListPageShell 首屏加载保留真实表头与微光条、展示底部分页占位栏并驱动顶部进度条', async () => {
  const container = render(<LoadingTableHarness />, 'card')

  await expect.element(page.getByRole('columnheader', { name: '名称' })).toBeVisible()
  expect(container.querySelector('.table-loading-shimmer')).not.toBeNull()
  expect(container.textContent).toContain(m.list_pagination_total({ total: '—' }))
  await expect.poll(() => getRouteProgressPending()).toBe(true)

  await page.getByRole('button', { name: '完成加载' }).click()
  await expect.element(page.getByRole('cell', { name: '张三' })).toBeVisible()
  expect(container.querySelector('.table-loading-shimmer')).toBeNull()
  expect(container.textContent).toContain(m.list_pagination_total({ total: 1 }))
  await expect.poll(() => getRouteProgressPending()).toBe(false)
})
