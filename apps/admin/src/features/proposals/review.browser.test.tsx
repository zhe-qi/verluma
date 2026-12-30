import '@/styles/index.css'

import { exportListKeys } from '@/app/modules/exports.gen'
import { dictQueryOptions } from '@/lib/dict-query'
import { orpc } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { ProposalCard, ProposalDecision } from '@verluma/contract'

import { ProposalReview } from './review'

const userId = crypto.randomUUID()
const id = crypto.randomUUID()
const updatedAt = '2026-12-18T00:00:00Z'
const targets = ['first', 'second'].map((username) => ({
  id: crypto.randomUUID(),
  username,
  departmentId: null,
  updatedAt,
  authorityVersion: '1',
}))
const parent = {
  id: crypto.randomUUID(),
  code: 'orders',
  name: '订单状态',
  isPublic: true,
  updatedAt,
}
const item = { kind: 'item', parent, label: '待处理', value: 'pending' } as const
const notices = [
  orpc.notices.list.key(),
  orpc.notifications.listNotices.key(),
  orpc.notifications.unreadSummary.key(),
]
const users = [
  orpc.users.list.key(),
  orpc.roles.listMembers.key(),
  orpc.users.getById.queryKey({ input: { id: targets[0]!.id } }),
  orpc.users.listSessions.queryKey({ input: { id: targets[1]!.id } }),
]
const dicts = [
  orpc.dicts.listItems.key({ input: { dictTypeId: parent.id } }),
  dictQueryOptions(parent.code).queryKey,
]
const exportsKeys = exportListKeys()
const allKeys: QueryKey[] = [
  ...notices,
  ...users,
  ...dicts,
  ...exportsKeys,
  dictQueryOptions('other').queryKey,
]

async function decide(
  diff: ProposalCard['diff'],
  result: ProposalCard['result'],
  button: string,
  lost = false,
) {
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: userId,
        username: 'tester',
        name: '测试账号',
        avatarUrl: null,
        departmentName: null,
        permissions: ['notice:read', 'notice:write'],
        roles: [],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  const reviewing = diff.kind === 'disable'
  let card: ProposalCard = {
    id,
    diff,
    actorId: reviewing ? crypto.randomUUID() : userId,
    reviewerId: reviewing ? userId : null,
    decidedAt: null,
    decidedBy: null,
    version: 1,
    digest: 'a'.repeat(64),
    source: 'external',
    client: 'host',
    expiresAt: '2099-12-18T00:00:00Z',
    jobStatus: null,
    result: null,
    state: reviewing ? 'review' : 'pending',
  }
  const decisions: ProposalDecision[] = []
  const reads: unknown[] = []
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const path = input instanceof Request ? input.url : String(input)
    if (path.endsWith('/proposals/capabilities')) {
      return Response.json({ json: { inbox: true } })
    }
    const json = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
    if (path.endsWith('/proposals/get')) {
      reads.push(json)
    } else if (path.endsWith('/proposals/decide')) {
      decisions.push(json)
      card = {
        ...card,
        version: 2,
        state: result ? (reviewing ? 'approved' : 'confirmed') : 'cancelled',
        result,
        decidedBy: userId,
        decidedAt: updatedAt,
      }
      if (lost) {
        throw new TypeError('决定响应丢失')
      }
    } else {
      throw new Error('意外的业务请求')
    }
    return Response.json({ json: card })
  })
  const client = new QueryClient()
  for (const key of allKeys) {
    client.setQueryData(key, 0)
  }
  const history = createMemoryHistory({ initialEntries: ['/#proposal=' + id] })
  const router = createRouter({
    history,
    routeTree: createRootRoute({ component: ProposalReview }),
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    root.unmount()
    host.remove()
    history.destroy()
    client.clear()
    fetcher.mockRestore()
    useAuthStore.setState({ auth })
  })
  root.render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  await page.getByRole('button', { name: button, exact: true }).click()
  await expect.poll(() => reads).toEqual([{ id }, { id }])
  await expect.poll(() => client.isMutating()).toBe(0)
  expect(decisions.map((d) => d.decision.action)).toEqual([
    result ? (reviewing ? 'approve' : 'confirm') : 'cancel',
  ])
  return allKeys.filter((key) => client.getQueryState(key)?.isInvalidated)
}

test('独立审批停用用户后刷新列表、详情和登录会话', async () => {
  expect(
    await decide(
      { kind: 'disable', targets },
      { kind: 'disable', ids: targets.map((t) => t.id) },
      '批准并停用',
    ),
  ).toEqual(users)
})

test('创建字典项的决定响应丢失时只回查原提案，刷新对应字典项和公开字典', async () => {
  expect(
    await decide(
      item,
      { kind: 'item', id: crypto.randomUUID(), value: item.value },
      '确认执行',
      true,
    ),
  ).toEqual(dicts)
})

test('导出回执只刷新已安装的任务列表', async () => {
  expect(
    await decide(
      { kind: 'export', status: 'active', keyword: '', rows: [] },
      { kind: 'export', id: crypto.randomUUID() },
      '确认执行',
    ),
  ).toEqual(exportsKeys)
})

test('公告回执保留原有列表、收件箱和未读刷新', async () => {
  const before = { title: '公告', content: '旧正文' }
  const notice = {
    kind: 'notice',
    id: crypto.randomUUID(),
    targetVersion: 'a'.repeat(64),
    approvalRequired: true,
    before,
    after: { ...before, content: '新正文' },
  } as const
  expect(
    await decide(notice, { kind: 'notice', id: notice.id, updatedAt }, '确认保存草稿'),
  ).toEqual(notices)
})

test('取消提案只提交取消决定，不触发业务写入或刷新', async () => {
  expect(await decide(item, null, '取消任务')).toEqual([])
})
