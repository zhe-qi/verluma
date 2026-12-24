import { createHash, randomUUID } from 'node:crypto'

import fastifyRateLimit from '@fastify/rate-limit'
import { hashPassword } from 'better-auth/crypto'
import { Layer, ManagedRuntime } from 'effect'
import Fastify, { type LightMyRequestResponse } from 'fastify'
import { expect, it } from 'vitest'

import { AuthService } from '#infra/auth.layer'
import { DbService } from '#infra/db.layer'
import { parseExternalConfig } from '#infra/external-config'
import { makeExternalOAuth } from '#infra/external-oauth'
import { registerExternalClients } from '#infra/external-register'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { accounts, users } from '@verluma/db/schema'

import { registerErrorHandlers } from '../errors.ts'
import { authPlugin } from './auth.plugin.ts'

const origin = 'https://auth.example.test'
const env = {
  NODE_ENV: 'production',
  APP_PUBLIC_URL: origin,
  ADMIN_ORIGIN: origin,
  BETTER_AUTH_URL: origin,
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
} as const
const clientId = 'rate-test'
const redirect = 'http://127.0.0.1:47017/callback'
const source = {
  EXTERNAL_ENABLED: 'true',
  EXTERNAL_CLIENTS: JSON.stringify([
    { clientId, name: '并发测试', redirectUris: [redirect], scopes: ['dict:read'] },
  ]),
}

function counts(responses: LightMyRequestResponse[]) {
  const totals: Record<string, number> = {}
  for (const { statusCode, headers } of responses) {
    let result = String(statusCode)
    if (statusCode === 429) {
      if (headers['x-retry-after']) {
        result = 'sdk-' + headers['x-retry-after']
      } else if (headers['retry-after']) {
        result = 'gateway'
      }
    }
    totals[result] = (totals[result] ?? 0) + 1
  }
  return totals
}

it('同一出口并发发现、登录和换令牌时分别计数两层限流', { timeout: 60_000 }, async () => {
  const harness = await createPgliteTestHarness()
  const runtime = ManagedRuntime.make(
    AuthService.layerLive(env, makeExternalOAuth(env, source)).pipe(
      Layer.provideMerge(Layer.mergeAll(harness.dbLayer, redisLayerStub())),
    ),
  )
  const app = Fastify()
  try {
    const auth = await runtime.runPromise(AuthService)
    const db = await runtime.runPromise(DbService)
    const config = parseExternalConfig(env, source)!
    await runtime.runPromise(registerExternalClients(db, config))
    const userId = randomUUID()
    const credentials = { username: 'oauth-rate', password: 'Test-only-passphrase-2026!' }
    await db.adapterDb
      .insert(users)
      .values({ id: userId, username: credentials.username, name: '并发测试' })
    await db.adapterDb.insert(accounts).values({
      userId,
      accountId: userId,
      providerId: 'credential',
      password: await hashPassword(credentials.password),
    })
    await app.register(fastifyRateLimit, {
      ipv6Subnet: 128,
      max: 300,
      timeWindow: '1 minute',
      skipOnError: true,
    })
    registerErrorHandlers(app)
    await app.register(authPlugin, {
      auth,
      publicUrl: origin,
      baseContext: await runtime.context(),
    })
    await app.ready()

    const ip = '192.0.2.1'
    const otherIp = '192.0.2.2'
    const login = (remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { origin },
        payload: credentials,
        remoteAddress,
      })
    // 在另一个地址完成登录和同意，确保压测出口的三个计数器均从零开始。
    const first = await login(otherIp)
    expect(first.statusCode).toBe(200)
    const cookie = first.cookies.map((c) => c.name + '=' + c.value).join('; ')
    const client = { client_id: clientId, redirect_uri: redirect, resource: config.resource }
    const verifier = 'a'.repeat(48)
    const query = new URLSearchParams({
      ...client,
      response_type: 'code',
      scope: 'dict:read',
      state: 'rate-test',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    const page = await app.inject({
      url: '/api/auth/oauth2/authorize?' + query,
      remoteAddress: otherIp,
      headers: { cookie, accept: 'application/json' },
    })
    expect(page.statusCode).toBe(200)
    const consent = await app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/consent',
      remoteAddress: otherIp,
      headers: { cookie, origin },
      payload: { accept: true, oauth_query: new URL(page.json().url).searchParams.toString() },
    })
    expect(consent.statusCode).toBe(200)
    const code = new URL(consent.json().url).searchParams.get('code')!
    const exchange = (value: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/token',
        remoteAddress: ip,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          ...client,
          grant_type: 'authorization_code',
          code: value,
          code_verifier: verifier,
        }).toString(),
      })
    // 先发满令牌配额，再发两次，避免并发调度把唯一有效的授权码随机排在窗口外。
    const [discovery, tokens, logins] = await Promise.all([
      Promise.all(
        Array.from({ length: 24 }, () =>
          app.inject({
            url: '/api/auth/.well-known/oauth-authorization-server',
            remoteAddress: ip,
          }),
        ),
      ),
      Promise.all([exchange(code), ...Array.from({ length: 19 }, () => exchange(randomUUID()))]),
      Promise.all(Array.from({ length: 22 }, () => login(ip))),
    ])
    tokens.push(...(await Promise.all([exchange(randomUUID()), exchange(randomUUID())])))
    expect({
      discovery: counts(discovery),
      tokens: counts(tokens),
      logins: counts(logins),
    }).toEqual({
      discovery: { 200: 24 },
      tokens: { 200: 1, 400: 19, 'sdk-60': 2 },
      logins: { 200: 3, 'sdk-10': 17, gateway: 2 },
    })
    // 发现与换令牌共用网关每分钟 300 次配额。分散到三个根路径，避免触及 SDK 的单路径限制。
    const paths = [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/admin/mcp',
      '/.well-known/oauth-authorization-server/api/auth',
    ]
    const remaining = 300 - discovery.length - tokens.length
    const probes = await Promise.all(
      Array.from({ length: remaining + 1 }, (_, index) =>
        app.inject({ method: 'HEAD', url: paths[index % paths.length]!, remoteAddress: ip }),
      ),
    )
    expect(counts(probes)).toEqual({ 200: remaining, gateway: 1 })
    expect((await login(otherIp)).statusCode).toBe(200)
  } finally {
    await app.close()
    await runtime.dispose()
    await harness.close()
  }
})
