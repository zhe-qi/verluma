import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import { ForceChangePasswordDialog } from '@/features/auth/force-change-password-dialog'
import { getKnownErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { ORPCError } from '@orpc/client'
import { createFileRoute, redirect } from '@tanstack/react-router'

function AuthenticatedRouteComponent() {
  return (
    <>
      <AuthenticatedLayout />
      <ForceChangePasswordDialog />
    </>
  )
}

function isUnauthorizedError(error: unknown): boolean {
  if (error instanceof ORPCError) {
    return getKnownErrorStatus(error.code) === 401
  }
  if (error && typeof error === 'object' && 'status' in error) {
    return (error as { readonly status?: unknown }).status === 401
  }
  return false
}

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ context, location }) => {
    const { auth } = useAuthStore.getState()
    if (auth.user) {
      return
    }
    try {
      const me = await context.queryClient.fetchQuery(orpc.auth.me.queryOptions())
      auth.setProfile(me)
    } catch (error) {
      if (isUnauthorizedError(error)) {
        throw redirect({
          to: '/sign-in',
          search: { redirect: location.href },
        })
      }
      // 5xx 或后端服务不可用时交由错误边界呈现，避免把服务故障误踢回登录页
      throw error
    }
  },
  component: AuthenticatedRouteComponent,
})
