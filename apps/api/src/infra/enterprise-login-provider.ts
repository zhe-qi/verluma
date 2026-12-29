import { createHash } from 'node:crypto'

import { z } from 'zod'

import type { EnterpriseCredentials } from './enterprise-credentials.ts'
import {
  directoryAccess,
  directoryClient,
  type DirectoryApplication,
} from './enterprise-directory.ts'

export type LoginMode = 'web' | 'client'

interface LoginRequest {
  app: DirectoryApplication
  mode: LoginMode
  redirectUri: string
  verifier: string
}

export function authorizationUrl(
  { app, mode, redirectUri, verifier }: LoginRequest,
  state: string,
) {
  const params = { state, redirect_uri: redirectUri }
  switch (app.platform) {
    case 'wecom': {
      if (mode === 'client') {
        return (
          'https://open.weixin.qq.com/connect/oauth2/authorize?' +
          new URLSearchParams({
            ...params,
            appid: app.enterpriseId,
            agentid: app.appId,
            response_type: 'code',
            scope: 'snsapi_base',
          }) +
          '#wechat_redirect'
        )
      }
      return (
        'https://login.work.weixin.qq.com/wwlogin/sso/login?' +
        new URLSearchParams({
          ...params,
          login_type: 'CorpApp',
          appid: app.enterpriseId,
          agentid: app.appId,
        })
      )
    }
    case 'feishu':
      // 飞书客户端内同一网页授权入口可免扫码，浏览器使用平台托管的扫码页。
      return (
        'https://accounts.feishu.cn/open-apis/authen/v1/authorize?' +
        new URLSearchParams({
          ...params,
          client_id: app.appId,
          response_type: 'code',
          code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        })
      )
    case 'dingtalk':
      if (mode === 'client') {
        return null
      }
      return (
        'https://login.dingtalk.com/oauth2/auth?' +
        new URLSearchParams({
          ...params,
          client_id: app.appId,
          response_type: 'code',
          scope: 'openid corpid',
          prompt: 'consent',
        })
          .toString()
          .replaceAll('+', '%20')
      )
  }
}

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s)
const token = z.string().min(1).max(8192)
const success = z.literal(0)
const dingtalkUser = z.object({ errcode: success, result: z.object({ userid: identifier }) })

// 一次性授权码请求绝不自动重试。只读取身份字段，不存储上游原文或用户访问令牌。
export async function exchangeLoginCode({
  app,
  credentials,
  mode,
  code,
  redirectUri,
  verifier,
  signal,
}: LoginRequest & {
  credentials: EnterpriseCredentials
  code: string
  signal: AbortSignal
}): Promise<string> {
  const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }
  const request = async (
    url: string,
    body?: object,
    headers?: Record<string, string>,
  ): Promise<unknown> => {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: body ? { 'content-type': 'application/json' } : headers,
      redirect: 'error',
      signal: options.signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('平台登录请求失败')
    }
    return response.json()
  }
  switch (app.platform) {
    case 'feishu': {
      const data = await request('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
        grant_type: 'authorization_code',
        client_id: app.appId,
        client_secret: credentials.appSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      })
      const grant = z.object({ code: success, access_token: token }).parse(data)
      const user = await request(
        'https://open.feishu.cn/open-apis/authen/v1/user_info',
        undefined,
        { authorization: 'Bearer ' + grant.access_token },
      )
      return z
        .object({
          code: success,
          data: z.object({ tenant_key: z.literal(app.enterpriseId), open_id: identifier }),
        })
        .parse(user).data.open_id
    }
    case 'wecom': {
      const { accessToken } = await directoryAccess(app, credentials, { roleIds: [] }, options)
      const api = directoryClient(app.platform, accessToken, options)
      // 企业微信的非成员只有 openid，互联企业成员使用 CorpId/userid，两者都不能与本地 userid 对齐。
      const { userid } = z
        .object({ errcode: success, userid: identifier.refine((s) => !s.includes('/')) })
        .parse(
          await request(
            'https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?' +
              new URLSearchParams({ code, access_token: accessToken }),
          ),
        )
      z.object({
        errcode: success,
        agentid: z.coerce.string().pipe(z.literal(app.appId)),
        close: z.literal(0),
      }).parse(await api('/cgi-bin/agent/get', { agentid: app.appId }))
      return userid
    }
    case 'dingtalk': {
      const { accessToken } = await directoryAccess(app, credentials, { roleIds: [] }, options)
      const api = directoryClient(app.platform, accessToken, options)
      if (mode === 'client') {
        const info = await request(
          'https://oapi.dingtalk.com/topapi/v2/user/getuserinfo?' +
            new URLSearchParams({ access_token: accessToken }),
          { code },
        )
        return dingtalkUser.parse(info).result.userid
      }
      const grant = z.object({ corpId: z.literal(app.enterpriseId), accessToken: token }).parse(
        await request('https://api.dingtalk.com/v1.0/oauth2/userAccessToken', {
          clientId: app.appId,
          clientSecret: credentials.appSecret,
          code,
          grantType: 'authorization_code',
        }),
      )
      const { unionId } = z.object({ unionId: identifier }).parse(
        await request('https://api.dingtalk.com/v1.0/contact/users/me', undefined, {
          'x-acs-dingtalk-access-token': grant.accessToken,
        }),
      )
      // 个人开放标识必须通过本企业应用凭证换成通讯录 userid。
      const member = await api('/topapi/user/getbyunionid', {}, { unionid: unionId })
      return z
        .object({
          errcode: success,
          result: z.object({ userid: identifier, contact_type: z.literal(0) }),
        })
        .parse(member).result.userid
    }
  }
}
