import { LayoutProvider } from '@/context/layout-provider'
import { useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, vi } from 'vitest'
import { page } from 'vitest/browser'

import { type ContextEngineSection } from './access'
import ContextEnginePage from './index'

export function contextRouter(permissions: AdminAuthProfile['permissions']) {
  const root = createRootRoute()
  const path = (section: ContextEngineSection) =>
    section === 'library' ? '/context-engine' : `/context-engine/${section}`
  const sections = ['library', 'search', 'assessment', 'compare', 'evaluation'] as const
  const routes = sections.map((section) =>
    createRoute({
      getParentRoute: () => root,
      path: path(section),
      component: () => <ContextEnginePage section={section} />,
    }),
  )
  const history = createMemoryHistory({
    initialEntries: [path(permissions.includes('context:read') ? 'search' : 'library')],
  })
  const router = createRouter({ routeTree: root.addChildren(routes), history })
  return {
    element: <RouterProvider router={router} />,
    visit: (section: ContextEngineSection) => history.push(path(section)),
  }
}

interface Call {
  action: string
  input: Record<string, unknown>
}
export function mount(
  permissions: AdminAuthProfile['permissions'],
  reply: (call: Call, signal?: AbortSignal | null) => unknown,
  content?: React.ReactNode,
  extra?: React.ReactNode,
) {
  const { auth } = useAuthStore.getState()
  const user: AdminAuthProfile = {
    id: crypto.randomUUID(),
    name: '管理账号',
    username: null,
    avatarUrl: null,
    roles: [],
    permissions,
    isSuperAdmin: false,
    mustChangePassword: false,
    twoFactorEnabled: false,
    departmentName: null,
  }
  useAuthStore.setState({ auth: { ...auth, user } })
  const rootNode = document.createElement('div')
  document.body.append(rootNode)
  const root = createRoot(rootNode)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const calls: Call[] = []
  const originalUrl = location.href
  const mock = vi.spyOn(window, 'fetch').mockImplementation(async (url, init) => {
    const target = new URL(url instanceof Request ? url.url : String(url), originalUrl)
    expect(target.search).toBe('')
    expect(init?.method).toBe('POST')
    expect(target.pathname).toMatch(/^\/api\/rpc\/admin\/contextEngine\/\w+$/)
    const input: Record<string, unknown> =
      typeof init?.body === 'string' ? JSON.parse(init.body).json : {}
    const call = { action: target.pathname.split('/').at(-1)!, input }
    calls.push(call)
    const result = await reply(call, init?.signal)
    return result instanceof Response ? result : Response.json({ json: result })
  })
  onTestFinished(() => {
    mock.mockRestore()
    root.unmount()
    client.clear()
    useAuthStore.setState({ auth })
    rootNode.remove()
    return page.viewport(1024, 720)
  })
  const router = contextRouter(permissions)
  root.render(
    <QueryClientProvider client={client}>
      <LayoutProvider>
        {content ?? router.element}
        {extra}
      </LayoutProvider>
    </QueryClientProvider>,
  )
  return {
    visit: router.visit,
    calls,
    revoke: () => useAuthStore.setState({ auth: { ...auth, user: { ...user, permissions: [] } } }),
    checkPrivacy: () => {
      expect(location.href).toBe(originalUrl)
      expect(client.getMutationCache().getAll()).toEqual([])
      expect(client.getQueryCache().getAll()).toEqual([])
    },
  }
}
