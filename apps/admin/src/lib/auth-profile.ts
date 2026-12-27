import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

/** 凭据变更的回执不含账号状态，不能复用提交前的缓存或在途请求。 */
export function useRefreshAuthProfile(onRefreshed?: () => void) {
  const client = useQueryClient()
  const userId = useAuthStore((state) => state.auth.user?.id)
  const [needsRetry, setNeedsRetry] = useState(false)

  async function refreshProfile() {
    if (!userId || isSigningOut() || useAuthStore.getState().auth.user?.id !== userId) {
      return
    }
    const options = orpc.auth.me.queryOptions({
      staleTime: 0,
      retry: false,
      networkMode: 'always',
    })
    await client.cancelQueries({ queryKey: options.queryKey })
    // 全局 QueryCache 处理认证与服务故障。无响应的网络错误在此提示。
    const me = await client.query(options).catch((error) => {
      if (getRequestErrorStatus(error) === undefined) {
        applyServerError(error)
      }
      return undefined
    })
    // 强制改密和强制绑定时管理台布局尚未挂载，关闭弹窗前须同步更新身份。
    const auth = useAuthStore.getState().auth
    if (auth.user?.id !== userId || isSigningOut()) {
      return
    }
    if (me?.user.id !== userId) {
      setNeedsRetry(true)
      return
    }
    setNeedsRetry(false)
    auth.setProfile(me)
    onRefreshed?.()
  }

  return { refreshProfile, needsRetry }
}
