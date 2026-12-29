import '@/styles/index.css'

import { TooltipProvider } from '@/components/ui/tooltip'
import { LayoutProvider } from '@/context/layout-provider'
import { AuditLogsPage } from '@/features/system/audit-logs'
import { validateListSearch } from '@/lib/list-search'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { toast } from 'sonner'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { buildOffsetPage, type WorkbenchView } from '@verluma/contract'

import { Dashboard } from './index'

const view: WorkbenchView = {
  versionId: crypto.randomUUID(),
  sourceVersionId: null,
  title: '当前布局',
  createdAt: '2026-12-18T00:00:00Z',
  revision: 2,
  presetRevision: 'v1',
  readOnly: false,
  definition: {
    root: 'board',
    elements: {
      board: { type: 'Board', props: { range: '30d' }, children: ['feed'] },
      feed: { type: 'Activities', props: { range: 'shared', scope: 'personal', width: 'full' } },
    },
  },
}

function mount(save: typeof window.fetch) {
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: crypto.randomUUID(),
        name: '测试用户',
        username: 'demo',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        permissions: ['audit:read'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const history = createMemoryHistory({ initialEntries: ['/dashboard'] })
  const route = createRootRoute()
  const router = createRouter({
    history,
    routeTree: route.addChildren([
      createRoute({ getParentRoute: () => route, path: '/dashboard', component: Dashboard }),
      createRoute({
        getParentRoute: () => route,
        path: '/system/audit-logs',
        validateSearch: validateListSearch,
        component: AuditLogsPage,
      }),
    ]),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  client.setQueryData(orpc.dashboard.workbench.queryKey(), view)
  client.setQueryData(orpc.auth.me.key(), {})
  const log = { createdAt: view.createdAt, description: '', actorName: '测试用户' }
  const failedLogin = { ...log, id: 'failed', title: '异常登录', kind: 'security_login' }
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const path = input instanceof Request ? input.url : String(input)
    if (path.endsWith('/dashboard/workbench')) {
      return Response.json({ json: view })
    }
    if (path.endsWith('/dashboard/overview')) {
      return Response.json({
        json: {
          range: '30d',
          recentActivities: [
            { ...failedLogin, actionPath: '/system/audit-logs?tab=login' },
            {
              ...failedLogin,
              id: 'legacy',
              title: '旧版异常登录',
              actionPath: '/system/audit-logs',
            },
            {
              ...log,
              id: 'audit',
              title: '普通操作',
              kind: 'audit',
              actionPath: '/system/audit-logs',
            },
          ],
        },
      })
    }
    if (path.endsWith('/dashboard/workbenchPreview')) {
      return Response.json({ json: { ...view, versionId: null } })
    }
    if (path.endsWith('/dashboard/saveWorkbench') || path.endsWith('/dashboard/selectWorkbench')) {
      return save(input, init)
    }
    return Response.json({ json: buildOffsetPage({ items: [], page: 1, pageSize: 20, total: 0 }) })
  })
  const error = vi.spyOn(toast, 'error').mockReturnValue('error')
  onTestFinished(() => {
    root.unmount()
    error.mockRestore()
    fetcher.mockRestore()
    history.destroy()
    client.clear()
    useAuthStore.setState({ auth })
    host.remove()
  })
  root.render(
    <QueryClientProvider client={client}>
      <LayoutProvider>
        <TooltipProvider>
          <RouterProvider router={router} />
        </TooltipProvider>
      </LayoutProvider>
    </QueryClientProvider>,
  )
  return { client, error, fetcher }
}

const forbidden = () =>
  Response.json(
    {
      json: {
        defined: true,
        code: 'FORBIDDEN',
        message: '权限已变更',
        data: { traceId: 'workbench' },
      },
    },
    { status: 403 },
  )

test('保存被拒后同账号收紧权限仍保留个人布局草稿，切换账号清除草稿', async () => {
  const save = vi.fn<typeof fetch>(async () => forbidden())
  const { client } = mount(save)
  await page.getByRole('button', { name: '编辑布局' }).click()
  await page.getByRole('button', { name: '第 1 张卡片操作' }).click()
  await page.getByRole('menuitem', { name: '移除卡片' }).click()
  await page.getByRole('button', { name: '保存为新版本' }).click()
  await expect.poll(() => save.mock.calls.length).toBe(1)
  await expect.poll(() => client.isMutating()).toBe(0)
  const { auth } = useAuthStore.getState()
  const user = { ...auth.user!, permissions: [] }
  client.removeQueries({ queryKey: orpc.dashboard.key() })
  useAuthStore.setState({ auth: { ...auth, user } })
  await expect.poll(() => client.getQueryData(orpc.dashboard.workbench.queryKey())).toEqual(view)
  await expect.element(page.getByText(m.dashboard_workbench_empty())).toBeVisible()
  useAuthStore.setState({ auth: { ...auth, user: { ...user, id: crypto.randomUUID() } } })
  await expect.element(page.getByRole('button', { name: '编辑布局' })).toBeVisible()
})

test('断网与拒绝保存时显示错误并保留草稿和重试标识，拒绝后刷新权限', async () => {
  const saves = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('断网'))
    .mockImplementation(async () => forbidden())
  const { client, error } = mount(saves)
  await page.getByRole('button', { name: '编辑布局' }).click()
  await page.getByRole('button', { name: '第 1 张卡片操作' }).click()
  await page.getByRole('menuitem', { name: '移除卡片' }).click()
  const save = page.getByRole('button', { name: '保存为新版本' })
  onlineManager.setOnline(false)
  try {
    await save.click()
    await expect.poll(() => saves.mock.calls.length, { timeout: 3000 }).toBe(1)
    await expect.element(save).toBeEnabled()
    expect(error).toHaveBeenCalledWith(m.error_page_network())
  } finally {
    onlineManager.setOnline(true)
  }
  await save.click()
  await expect.poll(() => saves.mock.calls.length).toBe(2)
  await expect.element(save).toBeEnabled()
  expect(saves.mock.calls[1]?.[1]?.body).toEqual(saves.mock.calls[0]?.[1]?.body)
  expect(error).toHaveBeenCalledWith(
    '权限已变更',
    expect.objectContaining({ description: m.error_trace({ traceId: 'workbench' }) }),
  )
  expect(client.getQueryState(orpc.auth.me.key())?.isInvalidated).toBe(true)
  await expect.element(page.getByText(m.dashboard_workbench_empty())).toBeVisible()
})

test('切换工作台被拒时显示错误并停留在预览', async () => {
  const select = vi.fn<typeof fetch>(async () => forbidden())
  const { error } = mount(select)
  await page.getByRole('button', { name: '工作台历史' }).click()
  await page.getByRole('button', { name: '预览', exact: true }).click()
  const useVersion = page.getByRole('button', { name: '使用此版本' })
  await useVersion.click()
  await expect.poll(() => select.mock.calls.length).toBe(1)
  await expect.element(useVersion).toBeEnabled()
  expect(error).toHaveBeenCalledWith('权限已变更', expect.anything())
})

test('异常登录动态在审计页打开登录日志，普通审计动态不带登录筛选', async () => {
  const { fetcher } = mount(vi.fn<typeof fetch>())
  await expect
    .element(page.getByRole('link', { name: '普通操作' }))
    .toHaveAttribute('href', '/system/audit-logs')
  await expect
    .element(page.getByRole('link', { name: '旧版异常登录' }))
    .toHaveAttribute('href', '/system/audit-logs?tab=login')
  await page.getByRole('link', { name: '异常登录', exact: true }).click()
  await expect
    .element(page.getByRole('tab', { name: '登录日志' }))
    .toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() =>
      fetcher.mock.calls.some(([url]) =>
        (url instanceof Request ? url.url : String(url)).endsWith('/auditLogs/listLoginLogs'),
      ),
    )
    .toBe(true)
})
