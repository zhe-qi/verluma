import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'

import { appError } from '#shared/errors'
import {
  oauthAccessTokens,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
} from '@verluma/db/schema'

import type { DbServiceShape } from './db.layer.ts'
import type { ExternalConfig } from './external-config.ts'

// 只维护同一签发方、同一资源下由本命令预登记的公开客户端，不能接管其他注册途径的同名客户端。
export function registerExternalClients(db: DbServiceShape, config: ExternalConfig) {
  const { issuer, resource, clients } = config
  const metadata = { managedBy: 'verluma:external', issuer, resource }
  const managed = sql<boolean>`${oauthClients.metadata} @> ${JSON.stringify(metadata)}::jsonb`
  const requested = new Set(clients.map((client) => client.clientId))
  return db.withTransaction(
    Effect.gen(function* () {
      // 覆盖尚无客户端行可锁的首次登记，也避免两份清单同时执行留下混合结果。
      yield* db.executeRows(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${'external-register:' + resource}, 0))`,
      )
      const existing = yield* db.use((d) =>
        d
          .select({
            clientId: oauthClients.clientId,
            managed,
            unavailable: sql<boolean>`${oauthClients.disabled}
              OR ${oauthClients.requirePKCE} IS NOT TRUE
              OR ${oauthClients.skipConsent} IS NOT FALSE
              OR ${oauthClients.tokenEndpointAuthMethod} IS DISTINCT FROM 'none'
              OR ${oauthClients.grantTypes} IS DISTINCT FROM ARRAY['authorization_code']::text[]`,
            owned: sql<boolean>`${oauthClients.userId} IS NOT NULL OR ${oauthClients.clientSecret} IS NOT NULL`,
            scopes: oauthClients.scopes,
            redirectUris: oauthClients.redirectUris,
            name: oauthClients.name,
          })
          .from(oauthClients)
          .where(or(managed, inArray(oauthClients.clientId, [...requested])))
          .for('update'),
      )
      if (
        existing.some(
          (row) => !row.managed || row.owned || (row.unavailable && requested.has(row.clientId)),
        )
      ) {
        return yield* appError('CONFLICT', { resource: '外部客户端归属、停用状态或认证策略' })
      }
      const removed = existing.filter((row) => !requested.has(row.clientId))
      if (removed.length) {
        // 外键连带移除授权、令牌和资源关联，恢复同名配置不会恢复旧授权。
        yield* db.use((d) =>
          d.delete(oauthClients).where(
            inArray(
              oauthClients.clientId,
              removed.map((row) => row.clientId),
            ),
          ),
        )
      }
      if (clients.length === 0) {
        return { registered: 0, removed: removed.length, invalidated: 0 }
      }

      // 插件可能已经写入资源策略，预登记不能覆盖管理员设定的密钥或访问限制。
      yield* db.use((d) =>
        d
          .insert(oauthResources)
          .values({
            identifier: resource,
            name: '管理端 MCP',
          })
          .onConflictDoNothing({ target: oauthResources.identifier }),
      )
      const [enabled] = yield* db.use((d) =>
        d
          .select({ id: oauthResources.id })
          .from(oauthResources)
          .where(and(eq(oauthResources.identifier, resource), eq(oauthResources.disabled, false)))
          .for('share'),
      )
      if (!enabled) {
        return yield* appError('CONFLICT', { resource: '外部助手资源已停用' })
      }
      const current = new Map(existing.map((row) => [row.clientId, row]))
      let invalidated = 0
      for (const client of clients) {
        const { clientId, name, redirectUris, scopes } = client
        const before = current.get(clientId)
        const settings = {
          name,
          redirectUris,
          scopes,
          skipConsent: false,
          requirePKCE: true,
          tokenEndpointAuthMethod: 'none',
          grantTypes: ['authorization_code'],
          responseTypes: ['code'],
          applicationType: 'native',
          subjectType: 'public',
        }
        if (!before) {
          yield* db.use((d) => d.insert(oauthClients).values({ clientId, ...settings, metadata }))
        }
        const [linked] = yield* db.use((d) =>
          d
            .insert(oauthClientResources)
            .values({ clientId, resourceId: resource })
            .onConflictDoNothing({
              target: [oauthClientResources.clientId, oauthClientResources.resourceId],
            })
            .returning({ id: oauthClientResources.id }),
        )
        if (before) {
          const allowed = new Set<string>(scopes)
          const redirectsChanged =
            before.redirectUris.length !== redirectUris.length ||
            before.redirectUris.some((uri) => !redirectUris.includes(uri))
          const reduced = !before.scopes || before.scopes.some((scope) => !allowed.has(scope))
          if (reduced || redirectsChanged || linked) {
            // 缩权、更换回调或重建已移除的资源关联时必须重新同意。纯扩权保留原授权范围。
            yield* db.use((d) =>
              d.delete(oauthConsents).where(eq(oauthConsents.clientId, clientId)),
            )
            yield* db.use((d) =>
              d.delete(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, clientId)),
            )
            yield* db.use((d) =>
              d.delete(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, clientId)),
            )
            invalidated++
          }
          if (
            reduced ||
            redirectsChanged ||
            before.scopes?.length !== scopes.length ||
            before.name !== name
          ) {
            yield* db.use((d) =>
              d.update(oauthClients).set(settings).where(eq(oauthClients.clientId, clientId)),
            )
          }
        }
      }
      return { registered: clients.length, removed: removed.length, invalidated }
    }),
  )
}
