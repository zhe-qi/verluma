import '@/styles/index.css'

import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import type { ExportFileFormat } from '@verluma/contract'

import { UserTransferDialogs } from './user-transfer-dialogs'

vi.mock('./use-task-submitted', () => ({ useTaskSubmitted: () => () => {} }))

function renderDialog(importing: boolean, initial: ExportFileFormat[]) {
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: crypto.randomUUID(),
        name: '测试管理员',
        username: 'tester',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
        permissions: [
          'user:write',
          'user:read',
          'import:read',
          'import:create',
          'export:create',
          'export:read',
        ],
      },
    },
  })
  const state = { formats: initial, attempts: [] as unknown[] }
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (input, init) => {
    const path = input instanceof Request ? input.url : String(input)
    if (path.includes('/formats')) {
      return Response.json({ json: { formats: state.formats } })
    }
    if (path.includes('/users/list')) {
      return Response.json({ json: { items: [], pagination: { total: 1 } } })
    }
    if (
      path.includes('/exports/createUsers') ||
      path.includes('/imports/downloadTemplate') ||
      path.includes('/imports/presignUpload')
    ) {
      state.attempts.push(typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined)
      return Response.json(
        {
          json: { code: 'UNPROCESSABLE_ENTITY', message: '格式已停用', status: 422, defined: true },
        },
        { status: 422 },
      )
    }
    throw new Error('非预期请求')
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  onTestFinished(() => {
    root.unmount()
    client.clear()
    host.remove()
    fetcher.mockRestore()
    useAuthStore.setState({ auth })
  })
  root.render(
    <QueryClientProvider client={client}>
      <UserTransferDialogs
        importing={importing}
        exportSelection={
          importing ? null : { filters: { status: 'active' }, visibleColumns: ['name'] }
        }
        closeImport={() => {}}
        closeExport={() => {}}
      />
    </QueryClientProvider>,
  )
  return state
}

test('导入只显示当前模板并拒绝拖入其他格式，失效后可重新获取清单', async () => {
  const state = renderDialog(true, ['csv'])
  const csv = page.getByRole('button', { name: '下载 .csv 模板' })
  await expect.element(csv).toBeEnabled()
  const file = document.querySelector<HTMLInputElement>('input[type=file]')!
  expect(file.accept).toBe('.csv')
  expect(document.body.textContent).not.toContain('下载 .xlsx 模板')
  const data = new DataTransfer()
  data.items.add(new File(['abc'], 'users.xlsx'))
  file
    .closest('[data-slot=file-dropzone]')!
    .dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true }))
  await expect.element(page.getByText('请选择支持的文件格式（CSV）。')).toBeVisible()
  expect(state.attempts).toHaveLength(0)
  state.formats = []
  await csv.click()
  await expect.element(page.getByText('当前没有可用的表格格式，请稍后重试。')).toBeVisible()
  expect(file.disabled).toBe(true)
  expect(state.attempts).toEqual([{ jobType: 'users', format: 'csv' }])
  state.formats = ['xlsx']
  await page.getByRole('button', { name: '重试' }).click()
  await expect.element(page.getByRole('button', { name: '下载 .xlsx 模板' })).toBeEnabled()
  expect(file.accept).toBe('.xlsx')
  expect(state.attempts).toHaveLength(1)
})

test('导出失败后撤下原格式并等待明确选取，不自动切换或重试写入', async () => {
  const state = renderDialog(false, ['csv'])
  const submit = page.getByRole('button', { name: '确认导出' })
  await expect.element(submit).toBeEnabled()
  await expect.element(page.getByRole('radio', { name: 'CSV' })).toBeChecked()
  state.formats = ['xlsx']
  await submit.click()
  await expect.element(page.getByText('原格式已不可用，请重新选择。')).toBeVisible()
  await expect.element(submit).toBeDisabled()
  const replacement = page.getByRole('radio', { name: 'XLSX' })
  await expect.element(replacement).not.toBeChecked()
  await page.getByText('XLSX', { exact: true }).click()
  await expect.element(submit).toBeEnabled()
  expect(state.attempts).toEqual([expect.objectContaining({ format: 'csv' })])
})
