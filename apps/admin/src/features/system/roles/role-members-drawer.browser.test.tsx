import '@/styles/index.css'

import { LayoutProvider } from '@/context/layout-provider'
import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { Role, RoleMember } from '@verluma/contract'

import { RoleMembersDrawer } from './role-members-drawer'

test('角色成员全选仅移除账号级手动授权，部门角色不能在此全局分配', async () => {
  const now = '2026-12-01T00:00:00Z'
  const role: Role = {
    id: crypto.randomUUID(),
    code: 'test',
    name: '成员查看',
    description: null,
    dataScope: 'SELF_ONLY',
    permissions: ['user:read'],
    customDepartmentIds: [],
    scopeOverrides: [],
    isSystem: false,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  }
  const member: RoleMember = {
    id: crypto.randomUUID(),
    name: '手动授权',
    username: 'manual',
    email: null,
    departmentId: null,
    departmentName: null,
    status: 'active',
    assignedAt: now,
    hasManualGlobalGrant: true,
  }
  const synced = {
    ...member,
    id: crypto.randomUUID(),
    name: '同步授权',
    username: 'synced',
    hasManualGlobalGrant: false,
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient()
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: crypto.randomUUID(),
        name: '管理员',
        username: 'admin',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        permissions: ['role:write', 'user:read', 'role:read'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  let removed: unknown
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const href = url instanceof Request ? url.url : String(url)
    if (href.includes('removeMembers')) {
      removed = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
      return Response.json({ json: { removedCount: 1 } })
    }
    const items = removed ? [synced] : [member, synced]
    return Response.json({
      json: { items, pagination: { page: 1, pageSize: 20, total: items.length, totalPages: 1 } },
    })
  })
  onTestFinished(() => {
    fetcher.mockRestore()
    root.unmount()
    client.clear()
    useAuthStore.setState({ auth })
    host.remove()
  })
  const render = (dataScope: Role['dataScope']) =>
    root.render(
      <QueryClientProvider client={client}>
        <LayoutProvider>
          <RoleMembersDrawer
            open
            role={{ ...role, dataScope }}
            onOpenChange={vi.fn<(open: boolean) => void>()}
          />
        </LayoutProvider>
      </QueryClientProvider>,
    )
  render('SELF_ONLY')
  const syncedCheckbox = page.getByRole('checkbox', { name: '选择成员 同步授权' })
  await expect.element(syncedCheckbox).toBeDisabled()
  await page.getByRole('checkbox', { name: '全选当前页成员' }).click()
  await expect.element(syncedCheckbox).not.toBeChecked()
  await page.getByRole('button', { name: '批量移出（1）' }).click()
  await expect.poll(() => removed).toEqual({ id: role.id, userIds: [member.id] })
  await expect.element(page.getByRole('checkbox', { name: '全选当前页成员' })).toBeDisabled()
  render('DEPT_ONLY')
  await expect.element(page.getByRole('button', { name: '批量添加成员' })).toBeDisabled()
})
