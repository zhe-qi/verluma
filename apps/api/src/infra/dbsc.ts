import { createHmac, timingSafeEqual } from 'node:crypto'

import { and, eq, exists, isNull, lt, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import { compactVerify, decodeJwt, decodeProtectedHeader, importJWK } from 'jose'
import { z } from 'zod'

import { sessions, users } from '@verluma/db/schema'

import { type DbServiceShape, type DrizzleDb } from './db.layer.ts'

export const DBSC_REGISTER_PATH = '/api/auth/dbsc/register'
export const DBSC_REFRESH_PATH = '/api/auth/dbsc/refresh'
const COOKIE_NAME = '__Host-verluma-dbsc'
const COOKIE_ATTRIBUTES = 'Path=/; Secure; HttpOnly; SameSite=Lax'
const GRANT_SECONDS = 300
const REGISTER_SECONDS = 90
const SLOT_SECONDS = 10
const CHALLENGE_SLOTS = 6
const BASE64URL = /^[A-Za-z0-9_-]+$/
const sessionIdSchema = z.uuid()

const jwkSchema = z.discriminatedUnion('kty', [
  z.object({
    kty: z.literal('EC'),
    crv: z.literal('P-256'),
    x: z.string().length(43).regex(BASE64URL),
    y: z.string().length(43).regex(BASE64URL),
    d: z.never().optional(),
  }),
  z.object({
    kty: z.literal('RSA'),
    n: z.string().min(342).max(683).regex(BASE64URL),
    e: z.literal('AQAB'),
    d: z.never().optional(),
  }),
])
const proofAlgorithm = z.enum(['ES256', 'RS256'])
const proofHeader = z.object({
  typ: z.literal('dbsc+jwt'),
  alg: proofAlgorithm,
  jwk: jwkSchema.optional(),
  crit: z.never().optional(),
  b64: z.never().optional(),
  jku: z.never().optional(),
  x5u: z.never().optional(),
  x5c: z.never().optional(),
})
const proofPayload = z.object({
  jti: z.string().min(1).max(128),
  aud: z.string().optional(),
  sub: z.string().optional(),
  key: jwkSchema.optional(),
})
type PublicJwk = z.infer<typeof jwkSchema>

async function verifyProof(
  proof: string | null,
  expectedUrl: string,
  binding?: { sessionId: string; publicKey: string },
): Promise<{ challenge: string; key: PublicJwk } | null> {
  if (!proof || proof.length > 4096 || /[^A-Za-z0-9_.-]/.test(proof)) {
    return null
  }

  try {
    const header = proofHeader.parse(decodeProtectedHeader(proof))
    // Chromium 将注册公钥放在 JOSE 头中，规范草案也定义了载荷中的公钥。
    const key = binding
      ? jwkSchema.parse(JSON.parse(binding.publicKey))
      : (header.jwk ?? jwkSchema.parse(decodeJwt(proof).key))
    if (header.alg !== (key.kty === 'EC' ? 'ES256' : 'RS256')) {
      return null
    }
    const publicKey = await importJWK(key, header.alg)
    if (publicKey instanceof Uint8Array || publicKey.type !== 'public') {
      return null
    }
    const algorithm = publicKey.algorithm
    if (
      key.kty === 'RSA' &&
      (!('modulusLength' in algorithm) ||
        typeof algorithm.modulusLength !== 'number' ||
        algorithm.modulusLength < 2048 ||
        algorithm.modulusLength > 4096)
    ) {
      return null
    }
    const verified = await compactVerify(proof, publicKey, { algorithms: proofAlgorithm.options })
    const payload = proofPayload.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(verified.payload)),
    )
    if (payload.aud !== undefined && payload.aud !== expectedUrl) {
      return null
    }
    if (payload.sub !== undefined && payload.sub !== binding?.sessionId) {
      return null
    }
    return { challenge: payload.jti, key }
  } catch {
    return null
  }
}

function readCookie(headers: Headers): string | undefined {
  return headers
    .get('cookie')
    ?.split(';')
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${COOKIE_NAME}=`))
    ?.slice(COOKIE_NAME.length + 1)
}

export function createDbsc(
  dbService: DbServiceShape,
  adminOrigin: string,
  secret: string,
  nowMillis: () => number,
) {
  const now = () => Math.floor(nowMillis() / 1000)
  const signedValue = (purpose: string, sessionId: string, value: number) =>
    `${value}.${createHmac('sha256', secret)
      .update(`verluma-dbsc:${purpose}:${adminOrigin}:${sessionId}:${value}`)
      .digest('base64url')}`

  function verifyValue(purpose: string, sessionId: string, input: string | undefined) {
    if (!input || !/^\d{1,12}\.[A-Za-z0-9_-]{43}$/.test(input)) {
      return null
    }
    const value = Number(input.split('.')[0])
    const expected = signedValue(purpose, sessionId, value)
    return expected.length === input.length &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(input))
      ? value
      : null
  }

  function grant(sessionId: string) {
    return `${COOKIE_NAME}=${signedValue('grant', sessionId, now() + GRANT_SECONDS)}; Max-Age=${GRANT_SECONDS}; ${COOKIE_ATTRIBUTES}`
  }

  const activeSession = (db: DrizzleDb, sessionId: string) =>
    and(
      eq(sessions.id, sessionId),
      sql`${sessions.expiresAt} > now()`,
      exists(
        db
          .select({ id: users.id })
          .from(users)
          .where(
            and(eq(users.id, sessions.userId), eq(users.status, 'active'), isNull(users.deletedAt)),
          ),
      ),
    )

  function authorize(sessionId: string, deviceBound: boolean, headers: Headers) {
    if (!deviceBound) {
      return { allowed: true }
    }
    const expiry = verifyValue('grant', sessionId, readCookie(headers))
    if (!headers.has('authorization') && expiry !== null && expiry > now()) {
      return { allowed: true, grantExpiresAt: expiry * 1000 }
    }
    return { allowed: false }
  }

  function offerRegistration(sessionId: string) {
    const challenge = signedValue('register', sessionId, now() + REGISTER_SECONDS)
    return {
      registration: `(ES256 RS256);path="${DBSC_REGISTER_PATH}";challenge="${challenge}"`,
      cookie: grant(sessionId),
    }
  }

  const register = Effect.fnUntraced(function* (sessionId: string, headers: Headers) {
    const proof = yield* Effect.promise(() =>
      verifyProof(headers.get('secure-session-response'), adminOrigin + DBSC_REGISTER_PATH),
    )
    if (!proof) {
      return new Response(null, { status: 403 })
    }
    const expires = verifyValue('register', sessionId, proof.challenge)
    if (expires === null || expires <= now()) {
      return new Response(null, { status: 403 })
    }

    const [bound] = yield* dbService.use((db) =>
      db
        .update(sessions)
        .set({
          deviceBound: true,
          devicePublicKey: JSON.stringify(proof.key),
          deviceRefreshSlot: 0,
        })
        .where(and(activeSession(db, sessionId), eq(sessions.deviceBound, false)))
        .returning({ sessionId: sessions.id }),
    )
    if (!bound) {
      return new Response(null, { status: 403 })
    }
    return Response.json(
      {
        session_identifier: sessionId,
        refresh_url: DBSC_REFRESH_PATH,
        scope: { origin: adminOrigin, include_site: false },
        credentials: [{ type: 'cookie', name: COOKIE_NAME, attributes: COOKIE_ATTRIBUTES }],
      },
      { headers: { 'cache-control': 'no-store', 'set-cookie': grant(sessionId) } },
    )
  })

  const refresh = Effect.fnUntraced(function* (headers: Headers) {
    const parsed = sessionIdSchema.safeParse(headers.get('sec-secure-session-id'))
    if (!parsed.success) {
      return new Response(null, { status: 400 })
    }
    const sessionId = parsed.data
    const [binding] = yield* dbService.use((db) =>
      db
        .select({ sessionId: sessions.id, publicKey: sessions.devicePublicKey })
        .from(sessions)
        .where(and(activeSession(db, sessionId), eq(sessions.deviceBound, true))),
    )
    if (!binding?.publicKey) {
      return Response.json(
        { session_identifier: sessionId, continue: false },
        {
          headers: { 'cache-control': 'no-store' },
        },
      )
    }
    const currentSlot = Math.floor(now() / SLOT_SECONDS)
    const jwt = headers.get('secure-session-response')
    if (!jwt) {
      const challenge = signedValue('refresh', sessionId, currentSlot)
      return new Response(null, {
        status: 403,
        headers: {
          'cache-control': 'no-store',
          'secure-session-challenge': `"${challenge}";id="${sessionId}"`,
        },
      })
    }
    const publicKey = binding.publicKey
    const proof = yield* Effect.promise(() =>
      verifyProof(jwt, adminOrigin + DBSC_REFRESH_PATH, { sessionId, publicKey }),
    )
    const slot = verifyValue('refresh', sessionId, proof?.challenge)
    if (slot === null || slot > currentSlot || slot <= currentSlot - CHALLENGE_SLOTS) {
      return new Response(null, { status: 403 })
    }
    const [accepted] = yield* dbService.use((db) =>
      db
        .update(sessions)
        .set({ deviceRefreshSlot: slot })
        .where(
          and(
            activeSession(db, sessionId),
            eq(sessions.deviceBound, true),
            lt(sessions.deviceRefreshSlot, slot),
          ),
        )
        .returning({ sessionId: sessions.id }),
    )
    if (!accepted) {
      return new Response(null, { status: 403 })
    }
    return new Response(null, {
      headers: { 'cache-control': 'no-store', 'set-cookie': grant(sessionId) },
    })
  })

  return { authorize, offerRegistration, register, refresh }
}
