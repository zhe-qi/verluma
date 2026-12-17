import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { LayoutProvider } from '@/context/layout-provider'
import { ForceChangePasswordDialog } from '@/features/auth/force-change-password-dialog'
import { StepUpDialog } from '@/features/auth/step-up-dialog'
import { TwoFactorEnableDialog } from '@/features/settings/two-factor-dialogs'
import { getRequestErrorStatus, isTransientRequestError } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { preloadRouteChunk } from '@/lib/route-chunks'
import { performSignOut } from '@/lib/sign-out'
import { useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, createFileRoute, redirect } from '@tanstack/react-router'

function AuthenticatedRouteComponent() {
  const user = useAuthStore((state) => state.auth.user)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  if (user?.mustChangePassword) {
    return <ForceChangePasswordDialog />
  }
  if (user?.twoFactorRequired && !user.twoFactorEnabled) {
    return (
      <LayoutProvider>
        <TwoFactorEnableDialog
          open
          required
          onOpenChange={(open) => {
            if (!open && !useAuthStore.getState().auth.user?.twoFactorEnabled) {
              void performSignOut({
                queryClient,
                navigateToSignIn: () => navigate({ to: '/sign-in', replace: true }),
              })
            }
          }}
        />
      </LayoutProvider>
    )
  }
  return (
    <>
      <AuthenticatedLayout />
      <StepUpDialog />
    </>
  )
}

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ context, location }) => {
    const { auth } = useAuthStore.getState()
    if (auth.user) {
      return
    }
    // 并行预加载当前目标路由的 JS chunk（仅脚本，不发业务请求），避免等 auth.me 返回后再串行拉取页面代码。
    preloadRouteChunk(location.pathname)
    try {
      // 首屏认证依赖这次读取，离线时也尝试请求，让路由能显示连接错误。
      const me = await context.queryClient.fetchQuery(
        orpc.auth.me.queryOptions({
          networkMode: 'always',
          retry: (failureCount, error) =>
            navigator.onLine &&
            failureCount < (import.meta.env.DEV ? 8 : 3) &&
            isTransientRequestError(error),
          // 开发 API 重启时缩短退避间隔，让认证读取更快恢复。
          retryDelay: import.meta.env.DEV
            ? (attempt) => Math.min(500 * 2 ** attempt, 2000)
            : undefined,
        }),
      )
      auth.setProfile(me)
      useTabsStore.getState().restore(location.pathname)
    } catch (error) {
      if (getRequestErrorStatus(error) === 401) {
        throw redirect({
          to: '/sign-in',
          search: { redirect: location.href },
        })
      }
      throw error
    }
  },
  component: AuthenticatedRouteComponent,
})
