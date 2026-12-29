import '@/styles/index.css'

import { LayoutProvider } from '@/context/layout-provider'
import { TwoFactorEnableDialog } from '@/features/settings/two-factor-dialogs'
import { useAuthStore } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { EnterpriseLoginFlow } from './index'

// Better Auth 在初始化时捕获 fetch；延迟到请求时读取当前用例的离线传输。
vi.mock('@/lib/auth-client', async () => {
  const { createAuthClient } = await import('better-auth/react')
  const { twoFactorClient } = await import('better-auth/client/plugins')
  return {
    authClient: createAuthClient({
      baseURL: window.location.origin,
      basePath: '/api/auth',
      plugins: [twoFactorClient()],
      fetchOptions: { customFetchImpl: (input, init) => window.fetch(input, init) },
    }),
  }
})

function render(children: ReactNode, handler: typeof window.fetch) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const client = new QueryClient()
  const fetcher = vi.spyOn(window, 'fetch').mockImplementation(handler)
  onTestFinished(() => {
    fetcher.mockRestore()
    root.unmount()
    client.clear()
    host.remove()
  })
  root.render(
    <StrictMode>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </StrictMode>,
  )
}

const entry = {
  id: crypto.randomUUID(),
  enterpriseId: 'test-corp',
  platform: 'dingtalk',
  web: false,
  client: true,
}
const pathOf = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : input, window.location.href).pathname

test('只展示启用的登录方式，钉钉免登桥返回的授权码仅交给本地会话接口', async () => {
  const onComplete = vi.fn<(twoFactor: boolean) => Promise<void>>(async () => {})
  const requestAuthCode = vi.fn<(args: { success: (data: { code: string }) => void }) => void>(
    ({ success }) => success({ code: 'demo-code' }),
  )
  vi.stubGlobal('dd', { requestAuthCode })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const bodies: unknown[] = []
  render(
    <EnterpriseLoginFlow
      disabled={false}
      onPending={vi.fn<(pending: boolean) => void>()}
      onComplete={onComplete}
    />,
    async (input, init) => {
      if (typeof init?.body === 'string') {
        bodies.push(JSON.parse(init.body))
      }
      switch (pathOf(input)) {
        case '/api/auth/enterprise/options':
          return Response.json([entry])
        case '/api/auth/enterprise/start':
          return Response.json({ url: null, state: 'once', clientId: 'demo', corpId: 'test-corp' })
        case '/api/auth/enterprise/complete':
          return Response.json({ twoFactorRedirect: true })
        default:
          throw new Error('未声明的请求')
      }
    },
  )
  await page.getByRole('button', { name: '在钉钉内免登' }).click()
  await expect.poll(() => onComplete.mock.calls.length).toBe(1)
  expect(onComplete).toHaveBeenCalledWith(true)
  expect(requestAuthCode).toHaveBeenCalledOnce()
  expect(page.getByRole('button', { name: '钉钉扫码登录' }).query()).toBeNull()
  expect(bodies).toEqual([
    { id: entry.id, mode: 'client' },
    { state: 'once', code: 'demo-code' },
  ])
})

test('扫码回到登录页后即清理标志，严格模式只消费一次', async () => {
  const location = window.location.href
  onTestFinished(() => window.history.replaceState(window.history.state, '', location))
  window.history.replaceState(window.history.state, '', '#enterprise-login')
  const onComplete = vi.fn<(twoFactor: boolean) => Promise<void>>(async () => {})
  render(
    <EnterpriseLoginFlow
      disabled={false}
      onPending={vi.fn<(pending: boolean) => void>()}
      onComplete={onComplete}
    />,
    async (input) => {
      if (pathOf(input) === '/api/auth/enterprise/options') {
        return Response.json([])
      }
      return Response.json({ ok: true })
    },
  )
  await expect.poll(() => onComplete.mock.calls.length).toBe(1)
  expect(onComplete).toHaveBeenCalledWith(false)
  expect(window.location.hash).toBe('')
})

test('首次绑定仅使用企业会话，不呈现本地口令输入框', async () => {
  const { auth } = useAuthStore.getState()
  onTestFinished(() => useAuthStore.setState({ auth }))
  useAuthStore.setState({
    auth: {
      ...auth,
      user: {
        id: crypto.randomUUID(),
        name: 'test',
        username: 'test',
        avatarUrl: null,
        departmentName: null,
        roles: [],
        permissions: [],
        isSuperAdmin: false,
        enterpriseManaged: true,
        mustChangePassword: false,
        twoFactorEnabled: false,
        twoFactorRequired: true,
      },
    },
  })
  render(
    <LayoutProvider>
      <TwoFactorEnableDialog required open onOpenChange={vi.fn<(pending: boolean) => void>()} />
    </LayoutProvider>,
    async (input) => {
      expect(pathOf(input)).toBe('/api/auth/two-factor/enable')
      return Response.json({
        method: 'totp',
        totpURI: 'otpauth://totp/demo?secret=DEMO',
        backupCodes: ['demo-code'],
      })
    },
  )
  const dialog = page.getByRole('dialog', { name: '请先开启两步验证' })
  await expect.element(dialog).toBeVisible()
  expect(dialog.getByLabelText('当前密码').query()).toBeNull()
  await dialog.getByRole('button', { name: '下一步' }).click()
  await expect.element(dialog.getByText('demo-code')).toBeVisible()
})
