import '@/styles/index.css'

import { LayoutProvider } from '@/context/layout-provider'
import { TwoFactorEnableDialog } from '@/features/settings/two-factor-dialogs'
import { orpcClient } from '@/lib/orpc'
import { clearStepUp, StepUpCancelled } from '@/lib/step-up'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { StepUpDialog } from './step-up-dialog'

function renderChallenge(reusable: boolean) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const challenge = 'c'.repeat(43)
  const proof = 'p'.repeat(43)
  const requests: string[] = []
  const submitted: unknown[] = []
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const path = (url instanceof Request ? url.url : url.toString()).split('/admin/')[1]!
    requests.push(path)
    if (path === 'auth/verifyStepUp') {
      submitted.push(typeof init?.body === 'string' ? JSON.parse(init.body).json : undefined)
      return Response.json({ json: { proof } })
    }
    if (new Headers(init?.headers).get('x-verluma-step-up') === proof) {
      return Response.json({ json: { deleted: true } })
    }
    return Response.json(
      {
        json: {
          defined: true,
          code: 'STEP_UP_REQUIRED',
          message: '请再次验证身份',
          data: {
            stepUp: {
              challenge,
              method: 'totp',
              operation: 'admin.' + path.replace('/', '.'),
              rpId: 'localhost',
              reusable,
            },
          },
        },
      },
      { status: 403 },
    )
  })
  onTestFinished(() => {
    clearStepUp()
    fetcher.mockRestore()
    root.unmount()
    host.remove()
  })
  root.render(<StepUpDialog />)
  return { requests, submitted, challenge }
}

test('收到复验要求后只重发一次，同类操作使用内存凭证', async () => {
  const { requests, submitted, challenge } = renderChallenge(true)
  const run = () =>
    orpcClient.users.assignRoles({
      id: crypto.randomUUID(),
      addRoleIds: [crypto.randomUUID()],
      removeRoleIds: [],
    })
  const pending = run()
  const dialog = page.getByRole('dialog')
  await expect.element(dialog.getByText('即将执行「分配角色」', { exact: false })).toBeVisible()
  await dialog.getByRole('textbox', { name: '动态验证码' }).fill('123456')
  await dialog.getByRole('button', { name: '验证并继续' }).click()
  await pending
  expect(submitted).toEqual([{ challenge, method: 'totp', code: '123456' }])
  await run()
  expect(requests).toEqual([
    'users/assignRoles',
    'auth/verifyStepUp',
    'users/assignRoles',
    'users/assignRoles',
  ])
})

test('取消逐次验证后不重发删除请求', async () => {
  const { requests } = renderChallenge(false)
  const pending = orpcClient.users
    .remove({ id: crypto.randomUUID() })
    .catch((error: unknown) => error)
  const dialog = page.getByRole('dialog')
  await expect.element(dialog.getByText('即将执行「删除用户」', { exact: false })).toBeVisible()
  await dialog.getByRole('button', { name: '取消' }).click()
  expect(await pending).toBeInstanceOf(StepUpCancelled)
  expect(requests).toEqual(['users/remove'])
})

test('强制绑定弹窗不能通过关闭按钮跳过，只提供继续或退出登录', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const queryClient = new QueryClient()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  onTestFinished(() => {
    root.unmount()
    queryClient.clear()
    host.remove()
  })
  root.render(
    <QueryClientProvider client={queryClient}>
      <LayoutProvider>
        <TwoFactorEnableDialog required open onOpenChange={onOpenChange} />
      </LayoutProvider>
    </QueryClientProvider>,
  )
  const dialog = page.getByRole('dialog', { name: '请先开启两步验证' })
  await expect.element(dialog).toBeVisible()
  expect(dialog.getByRole('button', { name: '关闭', exact: true }).query()).toBeNull()
  await dialog.getByRole('button', { name: '退出登录' }).click()
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
})
