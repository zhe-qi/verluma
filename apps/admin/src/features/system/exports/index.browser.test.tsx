import '@/styles/index.css'

import { useAuthStore } from '@/stores/auth-store'
import type * as Router from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { ExportsPage, type TaskTabProps } from './index'

const navigate = vi.hoisted(() => vi.fn<() => void>())
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof Router>()),
  getRouteApi: () => ({
    useSearch: () => ({ tab: 'exports', id: 'export-id' }),
    useNavigate: () => navigate,
  }),
}))
vi.mock('./exports-tab', () => ({
  ExportsTab: ({ tabBar }: TaskTabProps) => tabBar,
}))
vi.mock('./imports-tab', () => ({
  ImportsTab: ({ tabBar, detailId }: TaskTabProps) => (
    <>
      {tabBar}
      {detailId}
    </>
  ),
}))

test('只有导入读取权限时方向键留在唯一页签，不能进入导出链接指定的详情', async () => {
  const { auth } = useAuthStore.getState()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    root.unmount()
    host.remove()
    useAuthStore.setState({ auth })
  })
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: crypto.randomUUID(),
        name: '导入人员',
        username: 'importer',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        permissions: ['import:read'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  root.render(<ExportsPage />)
  const tab = page.getByRole('tab', { name: '导入任务' })
  await expect.element(tab).toHaveAttribute('aria-selected', 'true')
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1)
  expect(host.textContent).not.toContain('export-id')
  tab.element().focus()
  await userEvent.keyboard('{ArrowRight}{ArrowLeft}{Home}{End}')
  await expect.element(tab).toHaveFocus()
  expect(navigate).not.toHaveBeenCalled()
})
