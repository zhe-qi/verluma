import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { pgDateTimestamp, pgDateTimestampNow, uuidV7PrimaryKey } from '../columns.ts'
import { sessions, users } from './auth.ts'

// Better Auth JWT 插件用数据库返回的 id 作为 kid，密钥字段均由插件序列化。
export const jwks = pgTable('jwks', {
  id: uuidV7PrimaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: pgDateTimestampNow('created_at'),
  expiresAt: pgDateTimestamp('expires_at'),
  alg: text('alg'),
  crv: text('crv'),
})

// 协议 client_id 是注册时指定的文本标识，与数据库内部的 UUID 无关。
export const oauthClients = pgTable(
  'oauth_client',
  {
    id: uuidV7PrimaryKey(),
    clientId: text('client_id').notNull(),
    clientSecret: text('client_secret'),
    clientDiscoveryId: text('client_discovery_id'),
    disabled: boolean('disabled').notNull().default(false),
    skipConsent: boolean('skip_consent'),
    enableEndSession: boolean('enable_end_session'),
    subjectType: text('subject_type'),
    scopes: text('scopes').array(),
    clientCredentialsScopes: text('client_credentials_scopes').array().notNull().default([]),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
    name: text('name'),
    uri: text('uri'),
    icon: text('icon'),
    contacts: text('contacts').array(),
    tos: text('tos'),
    policy: text('policy'),
    softwareId: text('software_id'),
    softwareVersion: text('software_version'),
    softwareStatement: text('software_statement'),
    redirectUris: text('redirect_uris').array().notNull(),
    postLogoutRedirectUris: text('post_logout_redirect_uris').array(),
    backchannelLogoutUri: text('backchannel_logout_uri'),
    backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
    tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
    applicationType: text('application_type'),
    jwks: text('jwks'),
    jwksUri: text('jwks_uri'),
    grantTypes: text('grant_types').array(),
    responseTypes: text('response_types').array(),
    requirePKCE: boolean('require_pkce'),
    dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').notNull().default(false),
    referenceId: text('reference_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  },
  (t) => [
    uniqueIndex('oauth_client_client_id_uq').on(t.clientId),
    index('oauth_client_user_id_idx').on(t.userId),
  ],
)

export const oauthResources = pgTable(
  'oauth_resource',
  {
    id: uuidV7PrimaryKey(),
    identifier: text('identifier').notNull(),
    name: text('name').notNull(),
    accessTokenTtl: integer('access_token_ttl'),
    refreshTokenTtl: integer('refresh_token_ttl'),
    signingAlgorithm: text('signing_algorithm'),
    signingKeyId: uuid('signing_key_id').references(() => jwks.id, { onDelete: 'restrict' }),
    allowedScopes: text('allowed_scopes').array(),
    customClaims: jsonb('custom_claims').$type<Record<string, unknown>>(),
    dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required')
      .notNull()
      .default(false),
    disabled: boolean('disabled').notNull().default(false),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
    policyVersion: integer('policy_version').notNull().default(1),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  },
  (t) => [
    uniqueIndex('oauth_resource_identifier_uq').on(t.identifier),
    index('oauth_resource_signing_key_idx').on(t.signingKeyId),
  ],
)

const clientId = () =>
  text('client_id')
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: 'cascade' })

export const oauthClientResources = pgTable(
  'oauth_client_resource',
  {
    id: uuidV7PrimaryKey(),
    clientId: clientId(),
    resourceId: text('resource_id')
      .notNull()
      .references(() => oauthResources.identifier, { onDelete: 'cascade' }),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: pgDateTimestampNow('created_at'),
  },
  (t) => [
    uniqueIndex('oauth_client_resource_pair_uq').on(t.clientId, t.resourceId),
    index('oauth_client_resource_resource_idx').on(t.resourceId),
  ],
)

export const oauthConsents = pgTable(
  'oauth_consent',
  {
    id: uuidV7PrimaryKey(),
    clientId: clientId(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    scopes: text('scopes').array().notNull(),
    createdAt: pgDateTimestampNow('created_at'),
    updatedAt: pgDateTimestampNow('updated_at'),
  },
  (t) => [
    // 每位员工对同一客户端只有一份当前授权，撤销重授会产生新的 id。
    uniqueIndex('oauth_consent_client_user_uq').on(t.clientId, t.userId),
    index('oauth_consent_user_id_idx').on(t.userId),
  ],
)

// 即使只签发 JWT，授权码重放清理和登出也会查询两张令牌表。
// 首版不允许离线访问。业务层直接撤销登录会话时同步删除关联令牌，避免令牌失去会话约束。
export const oauthRefreshTokens = pgTable(
  'oauth_refresh_token',
  {
    id: uuidV7PrimaryKey(),
    token: text('token').notNull(),
    clientId: clientId(),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    expiresAt: pgDateTimestamp('expires_at').notNull(),
    createdAt: pgDateTimestampNow('created_at'),
    revoked: pgDateTimestamp('revoked'),
    rotatedAt: pgDateTimestamp('rotated_at'),
    rotationReplayResponse: text('rotation_replay_response'),
    rotationReplayExpiresAt: pgDateTimestamp('rotation_replay_expires_at'),
    authTime: pgDateTimestamp('auth_time'),
    confirmation: jsonb('confirmation').$type<Record<string, unknown>>(),
    scopes: text('scopes').array().notNull(),
  },
  (t) => [
    uniqueIndex('oauth_refresh_token_token_uq').on(t.token),
    index('oauth_refresh_token_client_user_idx').on(t.clientId, t.userId),
    index('oauth_refresh_token_session_idx').on(t.sessionId),
    index('oauth_refresh_token_user_idx').on(t.userId),
    index('oauth_refresh_token_code_idx').on(t.authorizationCodeId),
  ],
)

export const oauthAccessTokens = pgTable(
  'oauth_access_token',
  {
    id: uuidV7PrimaryKey(),
    token: text('token').notNull(),
    clientId: clientId(),
    sessionId: uuid('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    referenceId: text('reference_id'),
    authorizationCodeId: text('authorization_code_id'),
    resources: text('resources').array(),
    requestedUserInfoClaims: text('requested_user_info_claims').array(),
    refreshId: uuid('refresh_id').references(() => oauthRefreshTokens.id, { onDelete: 'cascade' }),
    expiresAt: pgDateTimestamp('expires_at').notNull(),
    createdAt: pgDateTimestampNow('created_at'),
    revoked: pgDateTimestamp('revoked'),
    confirmation: jsonb('confirmation').$type<Record<string, unknown>>(),
    scopes: text('scopes').array().notNull(),
  },
  (t) => [
    uniqueIndex('oauth_access_token_token_uq').on(t.token),
    index('oauth_access_token_client_user_idx').on(t.clientId, t.userId),
    index('oauth_access_token_session_idx').on(t.sessionId),
    index('oauth_access_token_user_idx').on(t.userId),
    index('oauth_access_token_code_idx').on(t.authorizationCodeId),
    index('oauth_access_token_refresh_idx').on(t.refreshId),
  ],
)
