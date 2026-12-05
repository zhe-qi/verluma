import { authClient } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { beginSignOut, endSignOut, useAuthStore } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { type QueryClient } from '@tanstack/react-query'

interface PerformSignOutOptions {
  readonly queryClient: QueryClient
  readonly navigateToSignIn: () => Promise<void>
}

/**
 * 主动退出登录的统一流程：
 * 1. 先取消在途查询并标记退出中，避免会话失效后旧的请求/SSE 事件触发失败提示；
 * 2. 注销服务端会话（失败也必须完成本地登出）；
 * 3. 清空本地身份后跳转登录页卸载已认证布局；
 * 4. 最后再重置标签与清空缓存，防止已认证页面用失效会话重取数据。
 */
export async function performSignOut({
  queryClient,
  navigateToSignIn,
}: PerformSignOutOptions): Promise<void> {
  beginSignOut()
  try {
    await queryClient.cancelQueries()
    try {
      const result = await authClient.signOut()
      if (result.error) {
        applyServerError(result.error)
      }
    } catch (error) {
      applyServerError(error)
    }
    // 先清空本地身份：登录页 beforeLoad 才会放行，SSE 也会随之断开
    useAuthStore.getState().auth.reset()
    await navigateToSignIn()
    // 已认证布局卸载后再重置标签与缓存，避免概览看板以失效会话挂载并请求 401
    useSettingsModalStore.getState().reset()
    useTabsStore.getState().reset()
    queryClient.clear()
  } finally {
    endSignOut()
  }
}
