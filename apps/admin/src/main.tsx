import './styles/index.css'

import { applyServerError, getKnownErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { startupConfigQuery } from '@/lib/startup-config'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { ORPCError } from '@orpc/client'
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createRouter } from '@tanstack/react-router'
import { StrictMode } from 'react'
import ReactDOM from 'react-dom/client'
import { toast } from 'sonner'
import { z } from 'zod'

import { TooltipProvider } from './components/ui/tooltip'
import { DirectionProvider } from './context/direction-provider'
import { FontProvider } from './context/font-provider'
import { ThemeProvider } from './context/theme-provider'
import { routeTree } from './routeTree.gen'

// 默认 Zod 校验提示与当前界面语言一致。
z.config(getLocale() === 'en' ? z.locales.en() : z.locales.zhCN())

let handlingUnauthorized = false

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        if (import.meta.env.DEV) {
          return false
        }
        if (failureCount > 2) {
          return false
        }
        return !(
          error instanceof ORPCError &&
          [401, 403, 404].includes(getKnownErrorStatus(error.code) ?? 0)
        )
      },
      refetchOnWindowFocus: import.meta.env.PROD,
      staleTime: 10 * 1000,
    },
    mutations: {
      onError: (error) => {
        if (error instanceof ORPCError) {
          const status = getKnownErrorStatus(error.code) ?? 500
          if (status === 403) {
            // ADR 0004：收到 403 时静默失效 auth.me 缓存，拉取最新权限投影
            void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
          }
        }
        applyServerError(error)
      },
    },
  },
  queryCache: new QueryCache({
    onError: (error) => {
      if (error instanceof ORPCError) {
        const status = getKnownErrorStatus(error.code) ?? 500
        if (status === 401) {
          if (handlingUnauthorized || isSigningOut()) {
            // 主动退出流程自行完成清理与跳转，避免重复弹出「会话已过期」失败提示
            return
          }
          handlingUnauthorized = true
          useAuthStore.getState().auth.reset()
          useTabsStore.getState().reset()
          // 必须清空 QueryClient 缓存，防止同浏览器切换账号后残留上一用户的数据快照
          queryClient.clear()
          const currentPath = router.history.location.pathname
          if (currentPath !== '/sign-in') {
            toast.error(m.auth_session_expired())
            const redirect = `${router.history.location.href}`
            void router.navigate({ to: '/sign-in', search: { redirect } }).finally(() => {
              handlingUnauthorized = false
            })
          } else {
            handlingUnauthorized = false
          }
          return
        }
        if (status === 403) {
          void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
          applyServerError(error)
          return
        }
        if (status >= 500) {
          applyServerError(error)
        }
      }
    },
  }),
})

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 0,
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

// 首屏静态骨架 #app-loading 在路由首次解析完成（含登录态校验）后淡出，
// 避免刷新时先白屏再跳到内容的观感问题；并设置兜底超时防止卡死。
function hideAppSplash() {
  const splash = document.getElementById('app-loading')
  if (!splash) {
    return
  }
  splash.setAttribute('data-hidden', 'true')
  window.setTimeout(() => splash.remove(), 260)
}

let unsubscribeResolved = () => {}
unsubscribeResolved = router.subscribe('onResolved', () => {
  unsubscribeResolved()
  hideAppSplash()
})
window.setTimeout(hideAppSplash, 10_000)

const rootElement = document.getElementById('root')!
if (!rootElement.innerHTML) {
  void queryClient.prefetchQuery(startupConfigQuery)
  const root = ReactDOM.createRoot(rootElement)
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <FontProvider>
            <DirectionProvider>
              <TooltipProvider>
                <RouterProvider router={router} />
              </TooltipProvider>
            </DirectionProvider>
          </FontProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </StrictMode>,
  )
}
