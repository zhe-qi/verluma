import '@/styles/index.css'

import { orpc, type orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { MemorySettings } from './memory-settings'

type Memory = Awaited<ReturnType<typeof orpcClient.ai.getMemory>>
const empty: Memory = {
  available: true,
  enabled: true,
  version: 0,
  preference: null,
  status: 'empty',
  cleanupPending: false,
}
const button = (name: string) => page.getByRole('button', { name, exact: true })

function mount(initial: Memory) {
  const auth = useAuthStore.getState().auth
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: 'memory-test',
        username: 'test',
        name: '测试用户',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        permissions: ['ai:use'],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })
  const client = new QueryClient()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const writes: unknown[] = []
  let current = initial
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/ai/changeMemory')) {
      const { json } = JSON.parse(typeof init.body === 'string' ? init.body : '')
      writes.push(json)
      const { change } = json
      current = {
        ...current,
        version: current.version + 1,
        ...(change === 'delete'
          ? { preference: null, cleanupPending: true, status: 'empty' }
          : change === 'pause' || change === 'resume'
            ? { enabled: change === 'resume' }
            : { preference: change, status: 'pending' }),
      }
    } else if (!url.endsWith('/ai/getMemory')) {
      throw new Error(url)
    }
    return Response.json({ json: current })
  })
  onTestFinished(() => {
    root.unmount()
    host.remove()
    client.clear()
    vi.unstubAllGlobals()
    useAuthStore.setState({ auth })
  })
  root.render(
    <QueryClientProvider client={client}>
      <MemorySettings />
    </QueryClientProvider>,
  )
  return {
    writes,
    client,
    synced: () => {
      current = { ...current, status: 'saved' }
    },
  }
}

test('主动保存单项，确认同步后展示已保存，修改、暂停、恢复和删除都使用最新版本', async () => {
  const { writes, synced } = mount(empty)
  await button(m.ai_memory_title()).click()
  await expect.element(button(m.ai_memory_save())).toBeDisabled()
  await page.getByRole('radio', { name: m.ai_memory_table() }).click()
  expect(writes).toEqual([])
  await button(m.ai_memory_save()).click()
  const status = page.getByRole('status', { name: m.ai_memory_title() })
  await expect.element(status.getByText(m.ai_memory_pending())).toBeVisible()
  await expect.element(status.getByText(m.ai_memory_saved())).not.toBeInTheDocument()
  synced()
  await expect.element(status.getByText(m.ai_memory_saved()), { timeout: 6000 }).toBeVisible()
  await page.getByRole('radio', { name: m.ai_memory_examples() }).click()
  await button(m.ai_memory_update()).click()
  await expect.element(status.getByText(m.ai_memory_examples())).toBeVisible()
  await button(m.ai_memory_pause()).click()
  await expect.element(status.getByText(m.ai_memory_paused())).toBeVisible()
  await button(m.ai_memory_resume()).click()
  await expect.element(button(m.ai_memory_pause())).toBeEnabled()
  await button(m.ai_memory_delete()).click()
  await button(m.common_cancel()).click()
  expect(writes).toHaveLength(4)
  await button(m.ai_memory_delete()).click()
  await button(m.common_confirm()).click()
  await expect.element(status.getByText(m.ai_memory_cleanup())).toBeVisible()
  await expect.element(status.getByText(m.ai_memory_examples())).not.toBeInTheDocument()
  expect(writes).toEqual(
    ['table', 'examples', 'pause', 'resume', 'delete'].map((change, expectedVersion) => ({
      change,
      expectedVersion,
    })),
  )
})

test('关闭服务后保留查看与本地删除，显示远端清理进度', async () => {
  const { writes } = mount({
    ...empty,
    available: false,
    version: 7,
    status: 'saved',
    preference: 'list',
  })
  await button(m.ai_memory_title()).click()
  await expect.element(page.getByText(m.ai_memory_offline())).toBeVisible()
  await expect
    .element(page.getByRole('status', { name: m.ai_memory_title() }).getByText(m.ai_memory_list()))
    .toBeVisible()
  await expect.element(page.getByRole('radio')).not.toBeInTheDocument()
  await expect.element(button(m.ai_memory_update())).not.toBeInTheDocument()
  await button(m.ai_memory_delete()).click()
  await button(m.common_confirm()).click()
  await expect
    .element(
      page.getByRole('status', { name: m.ai_memory_title() }).getByText(m.ai_memory_cleanup()),
    )
    .toBeVisible()
  expect(writes).toEqual([{ change: 'delete', expectedVersion: 7 }])
})

test('未配置服务且没有历史时隐藏', async () => {
  const initial = { ...empty, available: false }
  const { client } = mount(initial)
  await vi.waitFor(() =>
    expect(client.getQueryData(orpc.ai.getMemory.queryKey({ input: {} }))).toEqual(initial),
  )
  await expect.element(button(m.ai_memory_title())).not.toBeInTheDocument()
})
