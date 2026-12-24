import '@/styles/index.css'

import { LayoutProvider } from '@/context/layout-provider'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { NoticeDetail } from '@verluma/contract'

import { NoticeFormDialog } from './notice-form-dialog'

test('编辑期间刷新详情保留本地输入和原版本，重新打开才采用新版本', async () => {
  const original: NoticeDetail = {
    id: crypto.randomUUID(),
    version: 'a'.repeat(64),
    title: '原标题',
    content: '原正文',
    status: 'draft',
    noticeType: 'announcement',
    targetScope: 'all',
    targetDepartmentIds: [],
    targetRoleIds: [],
    isPinned: false,
    publishedAt: null,
    revokedAt: null,
    publisherId: null,
    publisherName: null,
    readCount: 0,
    createdAt: '2026-11-25T00:00:00Z',
    updatedAt: '2026-11-25T00:00:00Z',
  }
  const latest = { ...original, title: '新标题', version: 'b'.repeat(64) }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  let submitted: unknown
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (_, init) => {
    submitted = typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined
    return Response.json({ json: latest })
  })
  onTestFinished(() => {
    fetcher.mockRestore()
    root.unmount()
    client.clear()
    host.remove()
  })
  const render = (notice: NoticeDetail | null, open = true) =>
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <LayoutProvider>
            <NoticeFormDialog
              open={open}
              notice={notice}
              loading={!notice}
              failed={false}
              allowPublishNow={false}
              onOpenChange={onOpenChange}
              onRetry={vi.fn<() => void>()}
            />
          </LayoutProvider>
        </QueryClientProvider>,
      ),
    )
  const title = page.getByRole('textbox', { name: '公告标题' })
  render(original)
  await expect.element(title).toHaveValue(original.title)
  await title.fill('未保存输入')
  render(null)
  render(latest)
  await expect.element(title).toHaveValue('未保存输入')
  await page.getByRole('button', { name: '保存草稿' }).click()
  await expect.poll(() => onOpenChange.mock.calls).toEqual([[false, undefined]])
  expect(submitted).toMatchObject({
    title: '未保存输入',
    expectedVersion: original.version,
  })
  render(null, false)
  render(latest)
  await expect.element(title).toHaveValue(latest.title)
})
