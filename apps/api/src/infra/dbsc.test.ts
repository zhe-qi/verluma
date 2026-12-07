import { randomUUID } from 'node:crypto'

import { assert, describe, it } from '@effect/vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer } from 'effect'
import { CompactSign, exportJWK, generateKeyPair, type CompactJWSHeaderParameters } from 'jose'
import { afterAll, beforeAll } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { DbService } from './db.layer.ts'
import { DBSC_REFRESH_PATH, DBSC_REGISTER_PATH, createDbsc } from './dbsc.ts'
import { SessionStoreService } from './session-store.ts'

const origin = 'https://admin.example.test'
const encoder = new TextEncoder()

function signProof(
  key: CryptoKey | Uint8Array,
  header: CompactJWSHeaderParameters,
  payload: object,
) {
  return new CompactSign(encoder.encode(JSON.stringify(payload)))
    .setProtectedHeader(header)
    .sign(key)
}

describe('DBSC 设备证明', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(() => harness.close())

  for (const alg of ['ES256', 'RS256'] as const) {
    it.effect(`${alg} 注册和刷新需使用已绑定设备公钥`, () =>
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            const db = yield* DbService
            const sessionStore = yield* SessionStoreService
            const nowMs = yield* Clock.currentTimeMillis
            const id = randomUUID()
            yield* sessionStore.seedSession({
              id,
              userId: SEED_IDS.userSuperAdmin,
              token: `dbsc-test-${alg}`,
              expiresAt: Temporal.Instant.fromEpochMilliseconds(nowMs + 3_600_000),
            })
            const dbsc = createDbsc(
              db,
              sessionStore,
              origin,
              'dbsc-test-only-secret',
              () => 120_000,
            )
            const keyPair = yield* Effect.tryPromise(() => generateKeyPair(alg))
            const jwk = yield* Effect.tryPromise(() => exportJWK(keyPair.publicKey))
            const otherPair = yield* Effect.tryPromise(() => generateKeyPair(alg))
            const otherJwk = yield* Effect.tryPromise(() => exportJWK(otherPair.publicKey))
            const privateJwk = { ...jwk, d: 'private' }
            const header = { alg, typ: 'dbsc+jwt', ...(alg === 'ES256' ? { jwk } : {}) }
            const issued = dbsc.offerRegistration(id)
            const jti = /challenge="([^"]+)"/.exec(issued.registration)?.[1]
            const payload = {
              jti,
              aud: origin + DBSC_REGISTER_PATH,
              ...(alg === 'RS256' ? { key: jwk } : {}),
            }
            const readBinding = Effect.gen(function* () {
              const session = yield* sessionStore.findSessionById(id)
              const binding = yield* sessionStore.getDeviceBinding(id)
              return {
                bound: session?.session.deviceBound ?? false,
                key: binding?.publicKey ?? null,
                slot: binding?.refreshSlot ?? null,
              }
            })
            const invalidProofs = yield* Effect.tryPromise(() =>
              Promise.all([
                signProof(otherPair.privateKey, header, payload),
                signProof(keyPair.privateKey, { ...header, typ: 'JWT' }, payload),
                signProof(new Uint8Array(32), { ...header, alg: 'HS256' }, payload),
                signProof(keyPair.privateKey, { ...header, jwk: privateJwk }, payload),
                signProof(
                  keyPair.privateKey,
                  { ...header, jku: 'https://keys.example.test' },
                  payload,
                ),
                signProof(keyPair.privateKey, header, {
                  ...payload,
                  aud: 'https://other.example.test',
                }),
              ]),
            )
            for (const jwt of invalidProofs) {
              const denied = yield* dbsc.register(
                id,
                new Headers({ 'secure-session-response': jwt }),
              )
              assert.strictEqual(denied.status, 403)
            }
            assert.deepEqual(yield* readBinding, { bound: false, key: null, slot: null })

            const jwt = yield* Effect.tryPromise(() =>
              signProof(keyPair.privateKey, header, payload),
            )
            const registered = yield* dbsc.register(
              id,
              new Headers({ 'secure-session-response': jwt }),
            )
            assert.strictEqual(registered.status, 200)
            const binding = yield* readBinding
            assert.isTrue(binding.bound)
            assert.deepEqual(JSON.parse(binding.key!), jwk)

            const refreshHeaders = new Headers({ 'sec-secure-session-id': id })
            const challenged = yield* dbsc.refresh(refreshHeaders)
            assert.strictEqual(challenged.status, 403)
            const challenge = /^"([^"]+)"/.exec(
              challenged.headers.get('secure-session-challenge') ?? '',
            )?.[1]
            const refreshPayload = { jti: challenge, aud: origin + DBSC_REFRESH_PATH, sub: id }
            const refreshHeader = { alg, typ: 'dbsc+jwt' }
            const wrongKey = yield* Effect.tryPromise(() =>
              signProof(otherPair.privateKey, { ...refreshHeader, jwk: otherJwk }, refreshPayload),
            )
            refreshHeaders.set('secure-session-response', wrongKey)
            assert.strictEqual((yield* dbsc.refresh(refreshHeaders)).status, 403)
            assert.strictEqual((yield* readBinding).slot, 0)

            const refresh = yield* Effect.tryPromise(() =>
              signProof(keyPair.privateKey, refreshHeader, refreshPayload),
            )
            refreshHeaders.set('secure-session-response', refresh)
            assert.strictEqual((yield* dbsc.refresh(refreshHeaders)).status, 200)
            assert.strictEqual((yield* dbsc.refresh(refreshHeaders)).status, 403)
            assert.strictEqual((yield* readBinding).slot, 12)
          }),
        )
        .pipe(
          Effect.provide(
            Layer.merge(
              harness.dbLayer,
              SessionStoreService.layer.pipe(Layer.provide(redisLayerStub())),
            ),
          ),
        ),
    )
  }
})
