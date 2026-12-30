import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { z } from 'zod'

import type { EnterpriseCredentials } from './credentials.ts'

const origins = {
  dingtalk: 'https://oapi.dingtalk.com',
  feishu: 'https://open.feishu.cn',
  wecom: 'https://qyapi.weixin.qq.com',
}

export type DirectoryPlatform = keyof typeof origins

export interface DirectoryApplication {
  readonly platform: DirectoryPlatform
  readonly enterpriseId: string
  readonly appId: string
}

export interface DirectoryOptions {
  /** 只接受测试回环地址，拒绝重定向和任意代理。 */
  readonly origin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

type Params = Record<string, string>

export class DirectoryError extends Error {}

function endpoint(origin: string, path: string, options: DirectoryOptions) {
  const base = options.origin ?? origin
  if (options.origin !== undefined && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base)) {
    throw new DirectoryError('通讯录请求地址无效')
  }
  const url = new URL(path, base)
  if (url.origin !== base) {
    throw new DirectoryError('通讯录请求地址无效')
  }
  return url
}

async function send(
  url: URL,
  options: DirectoryOptions,
  body?: object,
  authorization?: Record<string, string>,
  retry = true,
): Promise<unknown> {
  const headers = new Headers(authorization)
  if (body) {
    headers.set('Content-Type', 'application/json')
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000)
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body && JSON.stringify(body),
    signal,
    redirect: 'error',
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (retry && (response.status === 429 || response.status >= 500)) {
      const seconds = Number(response.headers.get('Retry-After') ?? 1)
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 10) {
        await delay(Math.max(100, seconds * 1000), undefined, { signal: options.signal })
        return send(url, options, body, authorization, false)
      }
    }
    throw new DirectoryError(`通讯录请求失败（HTTP ${response.status}）`)
  }
  return response.json()
}

export function directoryClient(
  platform: DirectoryPlatform,
  accessToken: string,
  options: DirectoryOptions,
) {
  if (!Object.hasOwn(origins, platform) || !accessToken.trim()) {
    throw new DirectoryError('通讯录平台或凭证无效')
  }
  let requests = 0
  return async (path: string, query: Params = {}, body?: object) => {
    requests += 1
    if (requests > 10_000) {
      throw new DirectoryError('本批通讯录请求已达上限')
    }
    const hrm = platform === 'dingtalk' && path === '/v1.0/hrm/employees/dimissionInfos'
    const url = endpoint(hrm ? 'https://api.dingtalk.com' : origins[platform], path, options)
    url.search = new URLSearchParams(query).toString()
    if (platform === 'feishu') {
      return send(url, options, body, { Authorization: `Bearer ${accessToken}` })
    }
    if (hrm) {
      return send(url, options, body, { 'x-acs-dingtalk-access-token': accessToken })
    }
    url.searchParams.set('access_token', accessToken)
    return send(url, options, body)
  }
}

export type DirectoryClient = ReturnType<typeof directoryClient>

export async function pages<T extends string | number>(
  initial: T,
  next: (cursor: T) => Promise<T | undefined>,
) {
  const seen = new Set<T>()
  let cursor: T | undefined = initial
  while (cursor !== undefined) {
    if (seen.has(cursor)) {
      throw new DirectoryError('通讯录分页游标重复')
    }
    seen.add(cursor)
    // oxlint-disable-next-line no-await-in-loop -- 下一页依赖本次请求返回的游标。
    cursor = await next(cursor)
  }
}

const token = z.string().min(1).regex(/^\S+$/)
const seconds = z.int().positive()
const dingToken = z.object({ accessToken: token, expireIn: seconds })
const feishuToken = z.object({
  code: z.literal(0),
  access_token: token,
  expires_in: seconds,
  token_type: z.literal('Bearer'),
  scope: z.string(),
})
const wecomToken = z.object({ errcode: z.literal(0), access_token: token, expires_in: seconds })

interface DirectoryPermissions {
  readonly loginSubjectId?: string
  readonly includeTree?: boolean
  readonly roleIds: readonly string[]
  readonly trackedSubjectIds?: readonly string[]
}

function feishuScopes(query: DirectoryPermissions) {
  return [
    ...(query.loginSubjectId ? [] : ['directory:department:list']),
    ...(query.loginSubjectId || query.includeTree ? ['directory:department:read'] : []),
    'directory:department.base:read',
    'directory:department.parent_id:read',
    'directory:department.leader:read',
    ...(query.loginSubjectId ? [] : ['directory:employee:list']),
    'directory:employee.base.department:read',
    'directory:employee.base.active_status:read',
    'directory:employee.base.is_resigned:read',
    'directory:employee.work.staff_status:read',
    // 首轮也必须能按标识补查，避免成员离开可见范围后才发现缺少权限。
    'directory:employee:read',
    ...(query.roleIds.length ? ['contact:functional_role:readonly'] : []),
  ]
}

interface TokenProvider {
  scopes?: (query: DirectoryPermissions) => string[]
  exchange: (
    app: DirectoryApplication,
    appSecret: string,
    options: DirectoryOptions,
    scopes: string[],
  ) => Promise<{ accessToken: string; validSeconds: number }>
}

const tokenProviders: Record<DirectoryPlatform, TokenProvider> = {
  dingtalk: {
    async exchange(app, appSecret, options) {
      const url = endpoint('https://api.dingtalk.com', '/v1.0/oauth2/accessToken', options)
      const response = dingToken.parse(await send(url, options, { appKey: app.appId, appSecret }))
      return { accessToken: response.accessToken, validSeconds: response.expireIn }
    },
  },
  feishu: {
    scopes: feishuScopes,
    async exchange(app, appSecret, options, scopes) {
      const url = endpoint('https://accounts.feishu.cn', '/oauth/v3/token', options)
      const response = feishuToken.parse(
        await send(url, options, {
          grant_type: 'client_credentials',
          client_id: app.appId,
          client_secret: appSecret,
          scope: scopes.join(' '),
        }),
      )
      const granted = new Set(response.scope.split(' '))
      if (granted.size !== scopes.length || !scopes.every((scope) => granted.has(scope))) {
        throw new DirectoryError('飞书凭证未按请求授予只读范围')
      }
      return { accessToken: response.access_token, validSeconds: response.expires_in }
    },
  },
  wecom: {
    async exchange(app, appSecret, options) {
      const url = endpoint(origins.wecom, '/cgi-bin/gettoken', options)
      url.searchParams.set('corpid', app.enterpriseId)
      url.searchParams.set('corpsecret', appSecret)
      const response = wecomToken.parse(await send(url, options))
      return { accessToken: response.access_token, validSeconds: response.expires_in }
    },
  },
}

// 令牌仅在当前进程内复用。凭证轮换、应用、企业、权限或测试地址改变均不能复用旧值。
const cachedTokens = new Map<string, { accessToken: string; expiresAt: number }>()

export async function directoryAccess(
  app: DirectoryApplication,
  { appSecret }: EnterpriseCredentials,
  query: DirectoryPermissions,
  options: DirectoryOptions,
) {
  const provider = tokenProviders[app.platform]
  const scopes = provider.scopes?.(query) ?? []
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        options.origin,
        app.platform,
        app.enterpriseId,
        app.appId,
        appSecret,
        scopes,
      ]),
    )
    .digest('hex')
  const now = performance.now()
  let entry = cachedTokens.get(key)
  if (!entry || entry.expiresAt <= now) {
    const { accessToken, validSeconds } = await provider.exchange(app, appSecret, options, scopes)
    entry = { accessToken, expiresAt: now + Math.max(0, validSeconds - 60) * 1000 }
    for (const [id, old] of cachedTokens) {
      if (old.expiresAt <= now || cachedTokens.size >= 128) {
        cachedTokens.delete(id)
      }
    }
    if (entry.expiresAt > now) {
      cachedTokens.set(key, entry)
    }
  }
  return {
    accessToken: entry.accessToken,
    invalidate() {
      if (cachedTokens.get(key) === entry) {
        cachedTokens.delete(key)
      }
    },
  }
}
