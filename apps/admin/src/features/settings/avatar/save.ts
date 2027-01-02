import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import type { QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

// 头像接口禁止缓存。只下载一次，解码完成后再替换本地预览。
async function loadRemote(remote: string, local: string) {
  let src: string | undefined
  try {
    const response = await fetch(remote, { signal: AbortSignal.timeout(15000) })
    if (!response.ok) {
      return
    }
    src = URL.createObjectURL(await response.blob())
    const image = new Image()
    image.src = src
    await image.decode()
    const { auth } = useAuthStore.getState()
    if (auth.avatarPreview?.src === local && !isSigningOut()) {
      useAuthStore.setState({ auth: { ...auth, avatarPreview: { src, remote } } })
    } else {
      URL.revokeObjectURL(src)
    }
  } catch {
    // 上传已成功，远端暂时不可读时继续显示本次保存的同一份 WebP。
    if (src) {
      URL.revokeObjectURL(src)
    }
  }
}

export async function saveAvatar(client: QueryClient, id: string, blob: Blob | null) {
  const { auth } = useAuthStore.getState()
  if (isSigningOut() || auth.user?.id !== id || auth.pendingAvatar) {
    return
  }
  const avatarWebp = blob ? new File([blob], 'avatar.webp', { type: 'image/webp' }) : null
  const preview = { src: blob ? URL.createObjectURL(blob) : null }
  useAuthStore.setState({ auth: { ...auth, pendingAvatar: preview } })
  try {
    const saved = await orpcClient.auth.updateProfile({ avatarWebp })
    const current = useAuthStore.getState().auth
    if (current.pendingAvatar !== preview || current.user?.id !== id) {
      return
    }
    if (saved.id !== id || isSigningOut()) {
      useAuthStore.setState({ auth: { ...current, pendingAvatar: undefined } })
      return
    }
    const remote = saved.image
    useAuthStore.setState({
      auth: {
        ...current,
        pendingAvatar: undefined,
        user: { ...current.user, image: remote },
        avatarPreview: remote && preview.src ? { src: preview.src, remote } : undefined,
      },
    })
    if (remote && preview.src) {
      void loadRemote(remote, preview.src)
    }
    const queryKey = orpc.auth.me.queryKey()
    const state = client.getQueryState(queryKey)
    if (state?.data?.user.id === id) {
      if (state.fetchStatus !== 'idle' || state.isInvalidated || state.status === 'error') {
        void client.invalidateQueries({ queryKey })
      } else {
        client.setQueryData(
          queryKey,
          { ...state.data, user: { ...state.data.user, image: remote } },
          {
            updatedAt: state.dataUpdatedAt,
          },
        )
      }
    }
    void client.invalidateQueries({ queryKey: orpc.users.list.key() })
    toast.success(m.settings_profile_updated())
  } catch (error) {
    const current = useAuthStore.getState().auth
    if (current.pendingAvatar === preview) {
      useAuthStore.setState({ auth: { ...current, pendingAvatar: undefined } })
      applyServerError(error)
    }
  }
}
