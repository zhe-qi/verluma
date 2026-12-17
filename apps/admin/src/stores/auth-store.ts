import { clearStepUp } from '@/lib/step-up'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { create } from 'zustand'

import { type AuthMeOutput, type Permission } from '@verluma/contract'

export interface AdminAuthProfile {
  readonly id: string
  readonly username: string | null
  readonly name: string
  readonly avatarUrl: string | null
  readonly departmentName: string | null
  readonly dataScope: AuthMeOutput['dataScope']
  readonly roles: readonly string[]
  readonly permissions: readonly Permission[]
  readonly isSuperAdmin: boolean
  readonly mustChangePassword: boolean
  readonly twoFactorEnabled: boolean
  readonly twoFactorRequired?: boolean
}

interface AuthState {
  readonly auth: {
    readonly user: AdminAuthProfile | null
    readonly setProfile: (profile: AuthMeOutput | null) => void
    readonly reset: () => void
  }
}

function mapAuthMeToProfile(me: AuthMeOutput): AdminAuthProfile {
  return {
    id: me.user.id,
    username: me.user.username,
    name: me.user.name,
    avatarUrl: me.user.avatarUrl,
    departmentName: me.department?.name ?? null,
    dataScope: me.dataScope,
    roles: me.roles,
    permissions: me.permissions,
    isSuperAdmin: me.isSuperAdmin,
    mustChangePassword: me.user.mustChangePassword,
    twoFactorEnabled: me.user.twoFactorEnabled,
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

export const useAuthStore = create<AuthState>()((set, get) => ({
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
        },
      }))
    },
  },
}))
