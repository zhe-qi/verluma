import { oauthPlugins } from '@/app/modules/oauth.gen'
import { API_BASE_URL, buildApiUrl } from '@/lib/api-base'
import { m } from '@/paraglide/messages.js'
import { passkeyClient } from '@better-auth/passkey/client'
import capWasmUrl from '@cap.js/wasm/browser/cap_wasm_bg.wasm?url'
import hashwxWasmUrl from '@cap.js/wasm/browser/hashwx.wasm?url'
import { twoFactorClient, usernameClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'

export const authClient = createAuthClient({
  baseURL:
    API_BASE_URL ||
    (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:5173'),
  basePath: '/api/auth',
  fetchOptions: {
    credentials: 'include',
  },
  plugins: [usernameClient(), twoFactorClient(), passkeyClient(), ...oauthPlugins],
})

export function supportsPasskeys(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && 'PublicKeyCredential' in window
}

export interface CaptchaSolveResult {
  readonly token: string
  readonly provider: 'cap' | 'stub'
}

interface CaptchaProviderProbe {
  readonly provider?: 'cap' | 'stub'
}

let capWidgetReady: Promise<void> | null = null

/**
 * 惰性加载 `@cap.js/widget` 副作用脚本（注册 `window.Cap`）。
 * 必须先写入自托管 WASM 地址再导入，否则官方脚本会抢先回退到 jsDelivr CDN。
 */
async function ensureCapWidgetReady(): Promise<void> {
  if (typeof window === 'undefined') {
    return
  }
  window.CAP_CUSTOM_WASM_URL = capWasmUrl
  window.CAP_CUSTOM_HASHWX_URL = hashwxWasmUrl
  if (typeof window.Cap !== 'function') {
    capWidgetReady ??= import('@cap.js/widget')
      .then(() => undefined)
      .catch((cause: unknown) => {
        capWidgetReady = null
        throw cause
      })
    await capWidgetReady
  }
}

export async function getLoginCaptchaProvider(): Promise<CaptchaSolveResult['provider']> {
  const res = await fetch(buildApiUrl('/api/auth/captcha/challenge?scene=admin-login'), {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
  })
  if (!res.ok) {
    throw new Error(m.login_captcha_config_failed({ status: res.status }))
  }
  const probe = (await res.json()) as CaptchaProviderProbe | null
  if (probe?.provider !== 'cap' && probe?.provider !== 'stub') {
    throw new Error(m.login_captcha_failed())
  }
  return probe.provider
}

/** 只有明确配置开发桩时才签发测试令牌，Cap.js 每次提交都重新求解。 */
export async function solveLoginCaptcha(
  provider: CaptchaSolveResult['provider'],
): Promise<CaptchaSolveResult> {
  if (provider === 'stub') {
    return { token: 'stub-login-ok', provider: 'stub' }
  }

  await ensureCapWidgetReady()
  if (typeof window.Cap !== 'function') {
    throw new Error(m.login_captcha_load_failed())
  }

  const solver = new window.Cap({ apiEndpoint: buildApiUrl('/api/auth/captcha/') })
  const result = await solver.solve()
  if (!result.success || result.token.length === 0) {
    throw new Error(m.login_captcha_failed())
  }
  return { token: result.token, provider: 'cap' }
}

export interface DevQuickAccount {
  readonly roleDesc: () => string
  readonly username: string
  readonly password: string
}

/** 仅在非生产环境展示的快速填入测试账号（对应 `libs/db/src/seed.ts` 演示账号） */
export const DEV_QUICK_ACCOUNTS: readonly DevQuickAccount[] = [
  {
    roleDesc: m.login_admin_access,
    username: 'admin',
    password: 'VerlumaAdmin!2026',
  },
  {
    roleDesc: m.login_member_access,
    username: 'member',
    password: 'VerlumaMember!2026',
  },
]
