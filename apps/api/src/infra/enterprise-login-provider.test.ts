import { randomUUID } from 'node:crypto'

import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type { DirectoryApplication } from './enterprise-directory.ts'
import { authorizationUrl, exchangeLoginCode, type LoginMode } from './enterprise-login-provider.ts'

const redirectUri = 'https://admin.example.test/api/auth/enterprise/callback'
const code = 'only-once'
const verifier = 'v'.repeat(64)
const params = (platform: DirectoryApplication['platform'], mode: LoginMode = 'web') => ({
  app: { platform, appId: '123', enterpriseId: 'tenant' },
  credentials: { appSecret: randomUUID() },
  mode,
  verifier,
  redirectUri: redirectUri + '/' + platform,
  code,
  signal: AbortSignal.timeout(5000),
})
afterEach(() => {
  vi.restoreAllMocks()
})

it('固定回调、企业应用标识和三家平台的网页及客户端入口', () => {
  const web = new URL(authorizationUrl(params('wecom'), 'test')!)
  expect(web.origin).toBe('https://login.work.weixin.qq.com')
  expect(Object.fromEntries(web.searchParams)).toMatchObject({
    login_type: 'CorpApp',
    appid: 'tenant',
    agentid: '123',
    state: 'test',
    redirect_uri: redirectUri + '/wecom',
  })
  const client = new URL(authorizationUrl(params('wecom', 'client'), 'test')!)
  expect(client.origin).toBe('https://open.weixin.qq.com')
  expect(client.searchParams.get('scope')).toBe('snsapi_base')
  const ding = new URL(authorizationUrl(params('dingtalk'), 'test')!)
  expect(ding.searchParams.get('redirect_uri')).toBe(redirectUri + '/dingtalk')
  expect(ding.searchParams.get('scope')).toBe('openid corpid')
  expect(authorizationUrl(params('dingtalk', 'client'), 'test')).toBeNull()
  const feishu = new URL(authorizationUrl(params('feishu'), 'test')!)
  expect(feishu.searchParams.get('redirect_uri')).toBe(redirectUri + '/feishu')
  expect(feishu.searchParams.get('code_challenge_method')).toBe('S256')
  expect(feishu.searchParams.get('code_challenge')).toHaveLength(43)
  expect(feishu.href).not.toContain(verifier)
  expect(authorizationUrl(params('feishu', 'client'), 'test')).toBe(feishu.href)
})

it('飞书只用本企业的 open_id，不回退到 union_id 或其他企业标识', async () => {
  const request = params('feishu')
  const data = { tenant_key: 'tenant', open_id: 'app-member', union_id: 'other' }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(init?.redirect).toBe('error')
    if (input === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
      return Response.json({ code: 0, access_token: 'user-token' })
    }
    expect(input).toBe('https://open.feishu.cn/open-apis/authen/v1/user_info')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer user-token')
    return Response.json({ code: 0, data })
  })
  expect(await exchangeLoginCode(request)).toBe('app-member')
  const body = fetcher.mock.calls[0]?.[1]?.body
  expect(typeof body === 'string' ? JSON.parse(body) : null).toMatchObject({
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri + '/feishu',
    client_id: '123',
  })
  data.tenant_key = 'another'
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  data.tenant_key = 'tenant'
  data.open_id = ''
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  expect(fetcher).toHaveBeenCalledTimes(6)
})

it('钉钉严格校验企业和企业内部员工类型，拒绝外部联系人', async () => {
  const request = params('dingtalk')
  const grant = { corpId: 'another', accessToken: 'access' }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    switch (new URL(input instanceof Request ? input.url : input).pathname) {
      case '/v1.0/oauth2/accessToken':
        return Response.json({ accessToken: 'synthetic', expireIn: 7200 })
      case '/v1.0/oauth2/userAccessToken':
        return Response.json(grant)
      case '/v1.0/contact/users/me':
        return Response.json({ unionId: 'openid' })
      case '/topapi/user/getbyunionid':
        return Response.json({ errcode: 0, result: { contact_type: 1, userid: 'outside' } })
      default:
        throw new Error('未声明请求')
    }
  })
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  expect(fetcher).toHaveBeenCalledTimes(2)
  grant.corpId = 'tenant'
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  expect(fetcher).toHaveBeenCalledTimes(5)
})

it('企业微信只接受本企业的 userid，复核应用状态，授权码失败不重试', async () => {
  const request = params('wecom', 'client')
  let user: object = { errcode: 0, userid: 'employee' }
  let agent = '123'
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input)
    switch (url.pathname) {
      case '/cgi-bin/gettoken':
        return Response.json({ errcode: 0, access_token: 'access', expires_in: 7200 })
      case '/cgi-bin/auth/getuserinfo':
        return Response.json(user)
      case '/cgi-bin/agent/get':
        return Response.json({ errcode: 0, agentid: agent, close: 0 })
      default:
        throw new Error('未声明请求')
    }
  })
  expect(await exchangeLoginCode(request)).toBe('employee')
  agent = '999'
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  agent = '123'
  user = { errcode: 0, userid: 'other/employee' }
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  user = { errcode: 0, openid: 'outside' }
  await expect(exchangeLoginCode(request)).rejects.toThrow(z.ZodError)
  fetcher.mockClear().mockResolvedValueOnce(new Response(null, { status: 503 }))
  await expect(exchangeLoginCode(request)).rejects.toThrow('平台登录请求失败')
  expect(fetcher).toHaveBeenCalledTimes(1)
})
