import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { afterAll, beforeAll, onTestFinished } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { instantToDate } from '@verluma/db/columns'
import {
  jwks,
  oauthClientResources,
  oauthClients,
  oauthConsents,
  oauthResources,
  sessions,
  users,
} from '@verluma/db/schema'

import { DbService } from './db.layer.ts'
import {
  parseExternalConfig,
  parseExternalRegistrationConfig,
  type ExternalConfig,
} from './external-config.ts'
import { registerExternalClients } from './external-register.ts'

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
})
afterAll(() => harness.close())

const client: ExternalConfig['clients'][number] = {
  clientId: 'assistant',
  name: '本地助手',
  redirectUris: ['http://127.0.0.1:1234/callback'],
  scopes: ['notice:read'],
}
const resource = 'https://example.test/api/admin/mcp'
const config = {
  issuer: 'https://example.test/api/auth',
  resource,
  admin: 'https://example.test',
  secret: 'test',
}

const env = {
  NODE_ENV: 'test',
  APP_PUBLIC_URL: config.admin,
  ADMIN_ORIGIN: config.admin,
  BETTER_AUTH_URL: config.admin,
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
} as const
const empty = { EXTERNAL_ENABLED: 'true', EXTERNAL_CLIENTS: '[]' }

it('运行态和普通登记拒绝空清单，清空时拒绝未声明或非空的清单', () => {
  assert.throws(() => parseExternalConfig(env, empty))
  assert.throws(() => parseExternalRegistrationConfig(env, empty, 'register'))
  for (const value of [undefined, 'null', JSON.stringify([client])]) {
    assert.throws(() =>
      parseExternalRegistrationConfig(env, { ...empty, EXTERNAL_CLIENTS: value }, 'clear'),
    )
  }
})

it.effect('显式清空只移除同一签发方和资源的预登记，保留签名密钥、浏览器会话和其他客户端', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const clear = parseExternalRegistrationConfig(env, empty, 'clear')!
        const registration = { ...clear, clients: [client] }
        yield* registerExternalClients(db, registration)
        const [actor] = yield* db.use((d) =>
          d.insert(users).values({ name: '测试', username: 'employee' }).returning(),
        )
        const userId = actor!.id
        yield* db.use((d) =>
          d.insert(oauthConsents).values({
            userId,
            clientId: client.clientId,
            scopes: client.scopes,
            resources: [resource],
          }),
        )
        const [session] = yield* db.use((d) =>
          d
            .insert(sessions)
            .values({
              userId,
              token: 'test-session',
              expiresAt: instantToDate(Temporal.Instant.from('2030-01-01T00:00:00Z')),
            })
            .returning({ id: sessions.id }),
        )
        const [key] = yield* db.use((d) =>
          d.insert(jwks).values({ publicKey: '{}', privateKey: 'test' }).returning({ id: jwks.id }),
        )
        const foreign = { ...client, clientId: 'independent' }
        yield* db.use((d) => d.insert(oauthClients).values(foreign))
        yield* registerExternalClients(db, {
          ...registration,
          issuer: 'https://other.test/api/auth',
          resource: 'https://other.test/api/admin/mcp',
          clients: [{ ...client, clientId: 'other' }],
        })
        assert.strictEqual((yield* registerExternalClients(db, clear)).removed, 1)
        assert.strictEqual((yield* registerExternalClients(db, clear)).removed, 0)
        assert.sameDeepMembers(
          yield* db.use((d) => d.select({ clientId: oauthClients.clientId }).from(oauthClients)),
          [{ clientId: foreign.clientId }, { clientId: 'other' }],
        )
        assert.deepStrictEqual(yield* db.use((d) => d.select({ id: sessions.id }).from(sessions)), [
          session,
        ])
        assert.deepStrictEqual(yield* db.use((d) => d.select({ id: jwks.id }).from(jwks)), [key])
        yield* registerExternalClients(db, registration)
        assert.isEmpty(yield* db.use((d) => d.select().from(oauthConsents)))
      }),
    )
    .pipe(Effect.provide(harness.dbLayer)),
)

it.effect('预登记可重复执行；扩权不升级旧同意，缩权、换回调或移除后恢复配置也不会恢复授权', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const register = (...clients: ExternalConfig['clients']) =>
          registerExternalClients(db, { ...config, clients })
        const other = { ...client, clientId: 'other' }
        const expanded = { ...client, scopes: ['notice:read', 'dict:read'] } satisfies typeof client
        const [user] = yield* db.use((d) =>
          d.insert(users).values({ name: '测试', username: 'tester' }).returning(),
        )
        const grant = (app: typeof client) =>
          db.use((d) =>
            d
              .insert(oauthConsents)
              .values({
                clientId: app.clientId,
                userId: user!.id,
                scopes: app.scopes,
                resources: [resource],
              })
              .returning(),
          )
        const consents = db.use((d) => d.select().from(oauthConsents))
        yield* register(client, other)
        const [first] = yield* grant(client)
        const [second] = yield* grant(other)
        const [registered] = yield* db.use((d) =>
          d.select().from(oauthClients).where(eq(oauthClients.clientId, client.clientId)),
        )
        assert.isTrue(registered!.requirePKCE)
        assert.isFalse(registered!.skipConsent)
        assert.deepEqual(registered!.grantTypes, ['authorization_code'])
        assert.strictEqual(registered!.tokenEndpointAuthMethod, 'none')
        assert.isNull(registered!.clientSecret)
        yield* register(client, other)
        assert.deepStrictEqual(
          yield* db.use((d) =>
            d.select().from(oauthClients).where(eq(oauthClients.clientId, client.clientId)),
          ),
          [registered],
        )
        assert.lengthOf(yield* db.use((d) => d.select().from(oauthClientResources)), 2)
        yield* register(expanded, other)
        assert.sameDeepMembers(yield* consents, [first, second])
        assert.strictEqual((yield* register(client, other)).invalidated, 1)
        yield* register(expanded, other)
        assert.deepStrictEqual(yield* consents, [second])
        yield* grant(expanded)
        yield* register({ ...expanded, redirectUris: ['https://example.test/callback'] }, other)
        assert.deepStrictEqual(yield* consents, [second])
        yield* grant(expanded)
        assert.strictEqual((yield* register(other)).removed, 1)
        yield* register(expanded, other)
        assert.deepStrictEqual(yield* consents, [second])
        yield* grant(expanded)
        yield* db.use((d) =>
          d.delete(oauthClientResources).where(eq(oauthClientResources.clientId, client.clientId)),
        )
        yield* register(expanded, other)
        assert.deepStrictEqual(yield* consents, [second])
      }),
    )
    .pipe(Effect.provide(harness.dbLayer)),
)

it.effect('预登记不接管同名客户端，不启用已停用的资源或客户端', () =>
  harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const register = registerExternalClients(db, { ...config, clients: [client] })
        const [foreign] = yield* db.use((d) => d.insert(oauthClients).values(client).returning())
        assert.strictEqual((yield* Effect.flip(register)).code, 'CONFLICT')
        assert.deepStrictEqual(yield* db.use((d) => d.select().from(oauthClients)), [foreign])
        yield* db.use((d) => d.delete(oauthClients).where(eq(oauthClients.id, foreign!.id)))
        yield* register
        yield* db.use((d) =>
          d
            .update(oauthClients)
            .set({ disabled: true })
            .where(eq(oauthClients.clientId, client.clientId)),
        )
        assert.strictEqual((yield* Effect.flip(register)).code, 'CONFLICT')
        yield* db.use((d) =>
          d
            .update(oauthClients)
            .set({ disabled: false, skipConsent: true })
            .where(eq(oauthClients.clientId, client.clientId)),
        )
        assert.strictEqual((yield* Effect.flip(register)).code, 'CONFLICT')
        yield* db.use((d) =>
          d
            .update(oauthClients)
            .set({ skipConsent: false })
            .where(eq(oauthClients.clientId, client.clientId)),
        )
        yield* db.use((d) =>
          d
            .update(oauthResources)
            .set({ disabled: true })
            .where(eq(oauthResources.identifier, resource)),
        )
        assert.strictEqual((yield* Effect.flip(register)).code, 'CONFLICT')
      }),
    )
    .pipe(Effect.provide(harness.dbLayer)),
)

it('登记和运行时共享文件清单，仍需显式启用，清空不能误用非空清单', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-clients-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.json')
  await writeFile(file, JSON.stringify({ external: { clients: [client] } }))
  const settings = { VERLUMA_CONFIG_FILE: file, EXTERNAL_ENABLED: 'true' }
  assert.isNull(parseExternalConfig(env, { VERLUMA_CONFIG_FILE: file }))
  assert.deepEqual(parseExternalConfig(env, settings)?.clients, [client])
  assert.deepEqual(parseExternalRegistrationConfig(env, settings, 'register')?.clients, [client])
  assert.throws(() => parseExternalRegistrationConfig(env, settings, 'clear'))
})
