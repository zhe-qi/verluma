import { createHmac } from 'node:crypto'
import process from 'node:process'

import { z } from 'zod'

import type { AppEnv } from './env.ts'
import { configuredValue } from './runtime-config.ts'

export const scopes = [
  'notice:read',
  'notice:list',
  'notice:draft',
  'notice:propose',
  'role:read',
  'user:read',
  'dict:read',
  'dict:draft',
  'skills:read',
  'dict:propose',
] as const

const redirect = z.url().refine((value) => {
  const url = new URL(value)
  return (
    !url.username &&
    !url.password &&
    !value.includes('#') &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
  )
})
const clientsSchema = z.array(
  z.strictObject({
    clientId: z.string().regex(/^[\w.-]{1,100}$/),
    name: z.string().trim().min(1).max(100),
    redirectUris: z.array(redirect).min(1),
    scopes: z.array(z.enum(scopes)).min(1),
  }),
)

type ExternalEnv = Pick<
  AppEnv,
  'NODE_ENV' | 'APP_PUBLIC_URL' | 'ADMIN_ORIGIN' | 'BETTER_AUTH_SECRET' | 'BETTER_AUTH_URL'
>

export function parseExternalConfig(env: ExternalEnv, source: NodeJS.ProcessEnv = process.env) {
  return parseExternalRegistrationConfig(env, source, 'register')
}

// 清空是单独的运维动作。运行中的应用和普通预登记都不能接受空清单。
export function parseExternalRegistrationConfig(
  env: ExternalEnv,
  source: NodeJS.ProcessEnv,
  action: 'register' | 'clear',
) {
  const enabled = source['EXTERNAL_ENABLED']
  if (enabled === undefined || enabled === 'false') {
    return null
  }
  let clients: z.infer<typeof clientsSchema>
  try {
    clients = clientsSchema.parse(JSON.parse(configuredValue(source, 'EXTERNAL_CLIENTS') ?? ''))
  } catch {
    throw new Error('外部助手的授权配置无效')
  }
  if (
    enabled !== 'true' ||
    (action === 'clear') !== (clients.length === 0) ||
    new Set(clients.map((c) => c.clientId)).size !== clients.length ||
    clients.some(
      (c) =>
        new Set(c.scopes).size !== c.scopes.length ||
        new Set(c.redirectUris).size !== c.redirectUris.length ||
        (c.scopes.some((scope) =>
          ['notice:list', 'notice:draft', 'notice:propose'].includes(scope),
        ) &&
          !c.scopes.includes('notice:read')) ||
        ((c.scopes.includes('dict:propose') || c.scopes.includes('dict:draft')) &&
          !c.scopes.includes('dict:read')),
    )
  ) {
    throw new Error('外部助手的客户端或范围配置无效')
  }
  for (const value of [env.APP_PUBLIC_URL, env.ADMIN_ORIGIN, env.BETTER_AUTH_URL]) {
    const url = new URL(value)
    const local =
      env.NODE_ENV !== 'production' &&
      url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (
      (url.protocol !== 'https:' && !local) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('外部助手需要可信 HTTPS 地址')
    }
  }
  const issuer = new URL('/api/auth', env.APP_PUBLIC_URL).href
  if (new URL('/api/auth', env.BETTER_AUTH_URL).href !== issuer) {
    throw new Error('外部助手的认证地址和公开 API 必须同源')
  }
  return {
    issuer,
    resource: new URL('/api/admin/mcp', env.APP_PUBLIC_URL).href,
    admin: new URL(env.ADMIN_ORIGIN).origin,
    // 仅用于已有交接链接的签名，和 OAuth 的客户端凭证及令牌签名密钥分离。
    secret: createHmac('sha256', env.BETTER_AUTH_SECRET)
      .update('verluma:external:handoff:v1')
      .digest('base64url'),
    clients,
  }
}

export type ExternalConfig = NonNullable<ReturnType<typeof parseExternalConfig>>
