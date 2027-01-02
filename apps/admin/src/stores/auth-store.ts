import { clearStepUp } from '@/lib/step-up'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { createObjectStore } from '@/stores/object-store'

import { type AuthMeOutput, type Permission } from '@verluma/contract'

export interface AdminAuthProfile {
  readonly id: string
  readonly username: string | null
  readonly name: string
  readonly image: string | null
  readonly departmentId?: string | null
  readonly departmentName: string | null
  readonly roles: readonly string[]
  readonly permissions: readonly Permission[]
  readonly isSuperAdmin: boolean
  readonly enterpriseManaged?: boolean
  readonly mustChangePassword: boolean
  readonly twoFactorEnabled: boolean
  readonly twoFactorAvailable?: boolean
  readonly twoFactorRequired?: boolean
}

export function isLocalSuperAdmin(user: AdminAuthProfile | null) {
  return user?.isSuperAdmin === true && !user.enterpriseManaged
}

// 对同一账号的普通资料刷新不重置工作台和助手。
export function authAccessKey(user: AdminAuthProfile | null) {
  return JSON.stringify(
    user && [
      user.id,
      user.departmentId,
      user.roles.toSorted(),
      user.permissions.toSorted(),
      user.isSuperAdmin,
      Boolean(user.enterpriseManaged),
      user.mustChangePassword,
      Boolean(user.twoFactorRequired),
    ],
  )
}

interface AuthState {
  readonly auth: {
    readonly user: AdminAuthProfile | null
    // 未收到回执时保留本地预览，收到后仅为对应的远端地址复用图片。
    readonly pendingAvatar?: { readonly src: string | null }
    readonly avatarPreview?: { readonly src: string; readonly remote: string }
    readonly setProfile: (profile: AuthMeOutput | null) => void
    readonly reset: () => void
  }
}

function mapAuthMeToProfile(me: AuthMeOutput): AdminAuthProfile {
  return {
    id: me.user.id,
    username: me.user.username,
    name: me.user.name,
    image: me.user.image,
    departmentId: me.department?.id ?? null,
    departmentName: me.department?.name ?? null,
    roles: me.roles,
    permissions: me.permissions,
    isSuperAdmin: me.isSuperAdmin,
    enterpriseManaged: me.user.enterpriseManaged,
    mustChangePassword: me.user.mustChangePassword,
    twoFactorEnabled: me.user.twoFactorEnabled,
    twoFactorAvailable: me.twoFactorAvailable === true,
    twoFactorRequired: me.twoFactorRequired === true,
  }
}

/**
 * 主动退出登录进行中标记（模块级瞬时状态，不参与 React 订阅）：
 * 退出流程会先失效服务端会话，期间后台查询与 SSE 长连接会收到 401 / `revoked`，
 * 全局处理器据此跳过「会话已过期 / 已被下线」提示，避免退出时闪现一条误导性失败。
 */
let signingOut = false

export function beginSignOut(): void {
  signingOut = true
}

export function endSignOut(): void {
  signingOut = false
}

export function isSigningOut(): boolean {
  return signingOut
}

export const useAuthStore = createObjectStore<AuthState>((set, get) => ({
  auth: {
    user: null,
    setProfile: (profile) => {
      if (get().auth.user?.id !== profile?.user.id) {
        clearStepUp()
        useAiAssistantStore.getState().reset()
      }
      set((state) => ({
        auth: {
          ...state.auth,
          pendingAvatar:
            profile && state.auth.user?.id === profile.user.id
              ? state.auth.pendingAvatar
              : undefined,
          avatarPreview:
            profile &&
            state.auth.user?.id === profile.user.id &&
            state.auth.avatarPreview?.remote === profile.user.image
              ? state.auth.avatarPreview
              : undefined,
          user: profile ? mapAuthMeToProfile(profile) : null,
        },
      }))
    },
    reset: () => {
      clearStepUp()
      useAiAssistantStore.getState().reset()
      set((state) => ({
        auth: {
          ...state.auth,
          user: null,
          pendingAvatar: undefined,
          avatarPreview: undefined,
        },
      }))
    },
  },
}))

export function useProfileImage() {
  return useAuthStore(({ auth }) =>
    auth.pendingAvatar ? auth.pendingAvatar.src : (auth.avatarPreview?.src ?? auth.user?.image),
  )
}

useAuthStore.subscribe(({ auth }, previous) => {
  const pending = previous.auth.pendingAvatar?.src
  if (pending && pending !== auth.pendingAvatar?.src && pending !== auth.avatarPreview?.src) {
    URL.revokeObjectURL(pending)
  }
  const src = previous.auth.avatarPreview?.src
  if (src && src !== auth.avatarPreview?.src) {
    URL.revokeObjectURL(src)
  }
})
