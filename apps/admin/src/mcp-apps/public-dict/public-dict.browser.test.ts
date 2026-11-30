import { expect, onTestFinished, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { mountPublicDict } from './public-dict.tsx'

test('公开字典接收宿主结果，并通过宿主执行界面发起的查询', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const unmount = mountPublicDict(container)
  const postMessage = vi.spyOn(window.parent, 'postMessage')
  onTestFinished(() => {
    unmount()
    container.remove()
    postMessage.mockRestore()
    delete document.documentElement.dataset.theme
  })

  function receive(message: object) {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window.parent,
        data: { jsonrpc: '2.0', ...message },
      }),
    )
  }

  function request(method: string) {
    return postMessage.mock.calls
      .map(([message]) => message)
      .find((event) => event?.method === method)
  }

  await vi.waitFor(() => expect(request('ui/initialize')).toBeDefined())
  receive({
    id: request('ui/initialize').id,
    result: {
      protocolVersion: '2026-01-26',
      hostInfo: { name: '测试宿主', version: '1' },
      hostCapabilities: { serverTools: {} },
      hostContext: { theme: 'dark' },
    },
  })
  await expect.element(page.getByRole('button', { name: '查询' })).toBeEnabled()
  expect(document.documentElement.dataset.theme).toBe('dark')

  receive({
    method: 'ui/notifications/tool-result',
    params: {
      content: [],
      structuredContent: {
        code: 'record_status',
        name: '通用启停状态',
        items: [{ label: '启用', value: 'active', isDefault: true, sortOrder: 0, extra: null }],
      },
    },
  })
  await expect.element(page.getByRole('cell', { name: '启用' })).toBeVisible()

  const code = page.getByRole('textbox', { name: '字典编码' })
  await code.fill(' empty_dict ')
  await userEvent.keyboard('{Enter}')
  await vi.waitFor(() =>
    expect(request('tools/call')?.params).toMatchObject({
      name: 'dicts_getByCode',
      arguments: { code: 'empty_dict' },
    }),
  )
  await expect.element(page.getByRole('status')).toHaveTextContent('查询中…')
  receive({
    id: request('tools/call').id,
    result: { content: [], structuredContent: { code: 'empty_dict', name: '空字典', items: [] } },
  })
  await expect.element(page.getByRole('heading', { name: '空字典' })).toBeVisible()
  await expect.element(page.getByRole('status')).toHaveTextContent('暂无启用的字典项')

  receive({ id: 'teardown', method: 'ui/resource-teardown', params: {} })
  await vi.waitFor(() =>
    expect(postMessage.mock.calls.map(([message]) => message)).toContainEqual({
      jsonrpc: '2.0',
      id: 'teardown',
      result: {},
    }),
  )
})
