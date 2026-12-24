import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import {
  jwks,
  oauthAccessTokens,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
} from './external.ts'

const { id, createdAt, updatedAt } = baseColumnComments
const clientId = 'OAuth 客户端公开标识'
const grant = {
  id,
  clientId,
  createdAt,
  userId: '授权员工 ID',
  referenceId: '授权关联标识',
  scopes: '授权范围',
  resources: '授权资源标识列表',
  requestedUserInfoClaims: '请求的用户信息声明列表',
}
const token = {
  ...grant,
  token: '令牌存储摘要',
  sessionId: '签发时的登录会话 ID',
  authorizationCodeId: '来源授权码摘要',
  expiresAt: '令牌失效时间（UTC）',
  revoked: '令牌撤销时间（UTC）',
  confirmation: '持有者证明绑定信息',
}

export const externalComments = [
  describeTable(jwks, {
    table: 'Better Auth JWT 签名密钥',
    columns: {
      id: '签名密钥标识（JWT 的 kid）',
      publicKey: '序列化的公开 JWK',
      privateKey: '由 JWT 插件加密的私钥',
      createdAt,
      expiresAt: '签发密钥失效时间（UTC）',
      alg: '签名算法',
      crv: '椭圆曲线名称',
    },
  }),
  describeTable(oauthClients, {
    table: '外部助手 OAuth 客户端',
    columns: {
      id,
      clientId,
      createdAt,
      updatedAt,
      clientSecret: '机密客户端密钥存储值',
      clientDiscoveryId: '客户端发现来源标识',
      disabled: '是否停用',
      skipConsent: '是否跳过用户同意',
      enableEndSession: '是否允许发起退出登录',
      subjectType: '主体标识类型',
      scopes: '客户端允许申请的范围',
      clientCredentialsScopes: '客户端凭据授权允许的范围',
      userId: '客户端所有者 ID',
      name: '客户端名称',
      uri: '客户端主页',
      icon: '图标地址',
      contacts: '客户端联系渠道',
      tos: '服务条款地址',
      policy: '隐私政策地址',
      softwareId: '客户端软件标识',
      softwareVersion: '客户端软件版本',
      softwareStatement: '客户端软件声明',
      redirectUris: '允许的授权回调地址',
      postLogoutRedirectUris: '允许的退出后回调地址',
      backchannelLogoutUri: '后端登出通知地址',
      backchannelLogoutSessionRequired: '后端登出通知是否需要会话标识',
      tokenEndpointAuthMethod: '令牌端点认证方式',
      applicationType: '应用类型',
      jwks: '序列化的客户端公钥集',
      jwksUri: '客户端公钥集地址',
      grantTypes: '允许的授权类型',
      responseTypes: '允许的响应类型',
      requirePKCE: '是否强制使用 PKCE',
      dpopBoundAccessTokens: '是否要求访问令牌绑定 DPoP 证明',
      referenceId: '客户端关联标识',
      metadata: '客户端扩展元数据',
    },
  }),
  describeTable(oauthResources, {
    table: 'OAuth 受保护资源及签发策略',
    columns: {
      id,
      createdAt,
      updatedAt,
      identifier: '资源标识地址，对应令牌受众',
      name: '资源名称',
      accessTokenTtl: '访问令牌有效秒数',
      refreshTokenTtl: '刷新令牌有效秒数',
      signingAlgorithm: '指定签名算法',
      signingKeyId: '指定签名密钥标识',
      allowedScopes: '此资源允许的范围',
      customClaims: '资源自定义声明',
      dpopBoundAccessTokensRequired: '是否要求访问令牌绑定 DPoP 证明',
      disabled: '是否停用资源',
      policyVersion: '资源策略版本',
      metadata: '资源扩展元数据',
    },
  }),
  describeTable(oauthClientResources, {
    table: 'OAuth 客户端允许访问的资源',
    columns: {
      id,
      clientId,
      createdAt,
      resourceId: '资源标识地址',
      metadata: '关联扩展元数据',
    },
  }),
  describeTable(oauthConsents, {
    table: '员工对外部助手的当前授权',
    columns: { ...grant, updatedAt },
  }),
  describeTable(oauthAccessTokens, {
    table: 'OAuth 不透明访问令牌',
    columns: { ...token, refreshId: '来源刷新令牌 ID' },
  }),
  describeTable(oauthRefreshTokens, {
    table: 'OAuth 刷新令牌及轮换状态',
    columns: {
      ...token,
      rotatedAt: '令牌轮换时间（UTC）',
      rotationReplayResponse: '轮换重试响应',
      rotationReplayExpiresAt: '轮换重试响应失效时间（UTC）',
      authTime: '原始认证时间（UTC）',
    },
  }),
]
