import '@/styles/index.css'

import { getRouteProgressPending } from '@/app/routing/route-progress'
import { DataTable } from '@/components/data-table'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { RouteFallback } from '@/components/shells/route-fallback'
import { LayoutProvider } from '@/context/layout-provider'
import { adminTableFeatures, useTable, type AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test } from 'vitest'
import { page } from 'vitest/browser'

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
  })
  root.render(<LayoutProvider>{ui}</LayoutProvider>)
  return container
}

test.each(['card', 'page'] as const)(
  '路由加载沿用 %s 滚动布局，仅显示通用进度提示',
  async (mode) => {
    const container = render(<RouteFallback routeId="/_authenticated/system/users" />, mode)
    await expect.element(page.getByRole('status', { name: m.route_loading() })).toBeVisible()
    expect(container.querySelector('main')?.getAttribute('data-layout')).toBe(
      mode === 'card' ? 'fixed' : 'auto',
    )
    expect(container.querySelector('.table-loading-shimmer')).not.toBeNull()
    expect(container.querySelector('table, button, input, [role="checkbox"]')).toBeNull()
    expect(container.textContent).toBe('')
  },
)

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
      pagination={toPaginationState(loading ? undefined : { pageSize: 20, total: 1 }, {
        page: 1,
        setPage: () => {},
        handlePageSizeChange: () => {},
      })}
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

function LastPageHarness({ total }: { total: number }) {
  const [current, setCurrent] = useState(2)
  const [phase, setPhase] = useState('删除前')
  const count = phase === '删除前' ? 21 : total
  const rows = Math.max(0, count - (current - 1) * 20)
  return (
    <>
      <output>
        {phase} 第{current}页
      </output>
      {['刷新', '占位', '失败', '完成'].map((label) => (
        <button key={label} type="button" onClick={() => setPhase(label)}>
          {label}
        </button>
      ))}
      <ListPageShell
        {...getListQueryState(
          {
            isLoading: false,
            isFetching: phase === '刷新',
            isPlaceholderData: phase === '占位',
            isError: phase === '失败',
            error: phase === '失败' ? new Error('加载失败') : null,
            refetch: async () => {
              throw new Error('不应重试')
            },
          },
          rows,
        )}
        pagination={toPaginationState(
          { pageSize: 20, total: count },
          { page: current, setPage: setCurrent },
        )}
      >
        当前记录 {rows}
      </ListPageShell>
    </>
  )
}

test.each([360, 1024])('宽度 %i 删除末页记录仅在真实结果返回后纠正页码', async (width) => {
  await page.viewport(width, 720)
  onTestFinished(() => page.viewport(1024, 720))
  render(<LastPageHarness total={20} />)
  async function checkPhase(phase: string, expectedPage: number) {
    await page.getByRole('button', { name: phase, exact: true }).click()
    await expect.element(page.getByText(phase + ' 第' + expectedPage + '页')).toBeVisible()
  }
  await checkPhase('刷新', 2)
  await checkPhase('占位', 2)
  await checkPhase('失败', 2)
  await checkPhase('完成', 1)
  await expect.element(page.getByText('当前记录 20')).toBeVisible()
})
