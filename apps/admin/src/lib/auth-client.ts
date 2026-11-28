import { API_BASE_URL, buildApiUrl } from '@/lib/api-base'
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
  plugins: [usernameClient(), twoFactorClient(), passkeyClient()],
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

/**
 * 登录前人机校验：
 * - 先探测后端 provider；`stub` 开发态直接返回受控桩令牌；
 * - `cap` 生产态使用官方 `@cap.js/widget` 完成 SHA-256 PoW 求解与兑换，拿到一次性验证 token。
 */
export async function solveLoginCaptcha(): Promise<CaptchaSolveResult> {
  const res = await fetch(buildApiUrl('/api/auth/captcha/challenge?scene=admin-login'), {
    method: 'GET',
    credentials: 'include',
  })
  if (!res.ok) {
    throw new Error(`获取人机验证配置失败（HTTP ${res.status}）`)
  }
  const probe = (await res.json()) as CaptchaProviderProbe
  if (probe.provider !== 'cap') {
    return { token: 'stub-login-ok', provider: 'stub' }
  }

  await ensureCapWidgetReady()
  if (typeof window.Cap !== 'function') {
    throw new Error('人机验证组件加载失败，请刷新重试')
  }

  const solver = new window.Cap({ apiEndpoint: buildApiUrl('/api/auth/captcha/') })
  const result = await solver.solve()
  if (!result.success || result.token.length === 0) {
    throw new Error('人机验证未通过，请重试')
  }
  return { token: result.token, provider: 'cap' }
}

export interface DevQuickAccount {
  readonly label: string
  readonly roleDesc: string
  readonly username: string
  readonly password: string
}

/** 仅在非生产环境展示的快速填入测试账号（对应 `libs/db/src/seed.ts` 演示账号） */
export const DEV_QUICK_ACCOUNTS: readonly DevQuickAccount[] = [
  {
    label: '系统超管',
    roleDesc: '全部权限 · 全量数据',
    username: 'admin',
    password: 'VerlumaAdmin!2026',
  },
  {
    label: '普通成员',
    roleDesc: '只读基础配置 · 仅本人数据',
    username: 'member',
    password: 'VerlumaMember!2026',
  },
]
