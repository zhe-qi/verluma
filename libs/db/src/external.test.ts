import { resolve } from 'node:path'

import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { expect, it } from 'vitest'

import { instantToDate } from './columns.ts'
import {
  jwks,
  oauthAccessTokens,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthRefreshTokens,
  oauthResources,
  sessions,
  users,
} from './schema/index.ts'

it('外部助手用协议标识关联客户端和资源，按登录会话及授权生命周期清理', async () => {
  const pg = new PGlite({ extensions: { pg_trgm } })
  try {
    const db = drizzle({ client: pg })
    await migrate(db, { migrationsFolder: resolve(import.meta.dirname, '..', 'migrations') })
    const expiresAt = instantToDate(Temporal.Instant.from('2030-05-06T01:02:03.456Z'))
    const [user] = await db.insert(users).values({ name: '测试', username: 'tester' }).returning()
    const userId = user!.id
    const [session] = await db
      .insert(sessions)
      .values({ userId, token: 'test-session', expiresAt })
      .returning()
    const [key] = await db
      .insert(jwks)
      .values({ publicKey: '{}', privateKey: 'test', expiresAt, alg: 'EdDSA', crv: 'Ed25519' })
      .returning()
    expect(key!.createdAt).toBeInstanceOf(Date)
    expect(key!.expiresAt).toEqual(expiresAt)
    const clientId = 'local-assistant'
    const resourceId = 'https://example.test/api/admin/mcp'
    const scopes = ['notice:read', 'dict:read']
    const redirectUris = ['http://127.0.0.1:1234/callback?state=1,2']
    const metadata = { client: { version: 1 } }
    const [client] = await db
      .insert(oauthClients)
      .values({ clientId, redirectUris, metadata, scopes })
      .returning()
    expect(client).toMatchObject({
      clientId,
      redirectUris,
      metadata,
      scopes,
      clientCredentialsScopes: [],
    })
    const [resource] = await db
      .insert(oauthResources)
      .values({
        name: '测试资源',
        identifier: resourceId,
        signingKeyId: key!.id,
        allowedScopes: scopes,
      })
      .returning()
    expect(resource).toMatchObject({
      signingKeyId: key!.id,
      policyVersion: 1,
      allowedScopes: scopes,
    })
    const [link] = await db
      .insert(oauthClientResources)
      .values({ clientId, resourceId })
      .returning()
    await expect(
      pg.query('INSERT INTO oauth_client_resource (client_id, resource_id) VALUES ($1, $2)', [
        clientId,
        resourceId,
      ]),
    ).rejects.toMatchObject({ code: '23505' })
    await expect(
      pg.query('INSERT INTO oauth_client_resource (client_id, resource_id) VALUES ($1, $2)', [
        client!.id,
        resourceId,
      ]),
    ).rejects.toMatchObject({ code: '23503' })
    await expect(
      pg.query('INSERT INTO oauth_client_resource (client_id, resource_id) VALUES ($1, $2)', [
        clientId,
        resource!.id,
      ]),
    ).rejects.toMatchObject({ code: '23503' })
    const grant = { clientId, userId, scopes, resources: [resourceId] }
    const [consent] = await db.insert(oauthConsents).values(grant).returning()
    await expect(
      pg.query(
        'INSERT INTO oauth_consent (client_id, user_id, scopes) VALUES ($1, $2, ARRAY[]::text[])',
        [clientId, userId],
      ),
    ).rejects.toMatchObject({ code: '23505' })
    const token = {
      ...grant,
      sessionId: session!.id,
      authorizationCodeId: 'code-digest',
      expiresAt,
    }
    const [refresh] = await db
      .insert(oauthRefreshTokens)
      .values({ ...token, token: 'refresh-digest' })
      .returning()
    const [access] = await db
      .insert(oauthAccessTokens)
      .values({ ...token, token: 'access-digest', refreshId: refresh!.id })
      .returning()
    expect(access).toMatchObject({ ...token, refreshId: refresh!.id })
    for (const row of [key, client, resource, link, consent, access, refresh]) {
      expect(row!.id).toMatch(/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
    }
    await db.delete(sessions).where(eq(sessions.id, session!.id))
    expect(await db.select().from(oauthAccessTokens)).toEqual([])
    expect(await db.select().from(oauthRefreshTokens)).toEqual([])
    expect(await db.select().from(oauthConsents)).toEqual([consent])
    await db.delete(oauthConsents).where(eq(oauthConsents.id, consent!.id))
    const [regranted] = await db.insert(oauthConsents).values(grant).returning()
    expect(regranted!.id).not.toEqual(consent!.id)
    await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId))
    expect(await db.select().from(oauthConsents)).toEqual([])
    expect(await db.select().from(oauthClientResources)).toEqual([])
    expect(await db.select().from(oauthResources)).toEqual([resource])
    expect(await db.select().from(users)).toEqual([user])
  } finally {
    await pg.close()
  }
}, 10_000)
