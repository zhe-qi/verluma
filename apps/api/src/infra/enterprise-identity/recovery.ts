import { randomUUID } from 'node:crypto'

import { createOTP } from '@better-auth/utils/otp'
import { generateRandomString, symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { Effect } from 'effect'
import { z } from 'zod'

import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'

import { RedisService } from '../redis.layer.ts'

const material = z.object({ secret: z.string(), backupCodes: z.string() })
const pending = material.extend({
  tenantId: z.uuid(),
  id: z.uuid(),
  subjectId: z.string(),
  userId: z.uuid(),
  bindingId: z.uuid(),
  revision: z.string(),
  epoch: z.int(),
  expiresAt: z.number(),
  requestId: z.uuid(),
})
const denied = () => appError('UNAUTHORIZED')
const requestKey = (id: string) => 'enterprise:recovery:pending:' + id

// 密钥与备用码沿用 Better Auth 的加密格式。缓存中只有密文，管理端永远拿不到明文。
export const prepareReplacement = Effect.fnUntraced(function* (
  key: string,
  draftKey: string,
  label: string,
) {
  const redis = yield* RedisService
  const secret = generateRandomString(32)
  const backupCodes = Array.from({ length: 10 }, () => generateRandomString(16))
  const draft = yield* Effect.tryPromise({
    try: async () => ({
      secret: await symmetricEncrypt({ key, data: secret }),
      backupCodes: await symmetricEncrypt({ key, data: JSON.stringify(backupCodes) }),
    }),
    catch: denied,
  })
  yield* redis.set(draftKey, JSON.stringify(draft), 180)
  return { totpURI: createOTP(secret).url('Verluma', label), backupCodes }
})

export const submitReplacement = Effect.fnUntraced(function* (
  key: string,
  draftKey: string,
  code: string,
  attempt: Pick<
    z.infer<typeof pending>,
    'tenantId' | 'id' | 'subjectId' | 'bindingId' | 'userId' | 'epoch' | 'revision'
  >,
) {
  const redis = yield* RedisService
  const raw = yield* redis.getDel(draftKey)
  if (!raw) {
    return yield* denied()
  }
  const draft = yield* Effect.tryPromise({
    try: async () => {
      const result = material.parse(JSON.parse(raw))
      const secret = await symmetricDecrypt({ key, data: result.secret })
      return (await createOTP(secret).verify(code)) ? result : null
    },
    catch: denied,
  })
  if (!draft) {
    return yield* denied()
  }
  const requestId = randomUUID()
  const expiresAt = (yield* currentInstant).add({ minutes: 10 }).epochMilliseconds
  const value = yield* Effect.tryPromise({
    try: () =>
      symmetricEncrypt({
        key,
        data: JSON.stringify({ ...attempt, ...draft, requestId, expiresAt }),
      }),
    catch: denied,
  })
  yield* redis.set(requestKey(requestId), value, 600)
  return { requestId }
})

export const readReplacement = Effect.fnUntraced(function* (key: string, requestId: string) {
  const redis = yield* RedisService
  const data = yield* redis.get(requestKey(requestId))
  if (!data) {
    return null
  }
  const value = yield* Effect.tryPromise({
    try: async () => pending.parse(JSON.parse(await symmetricDecrypt({ key, data }))),
    catch: () => appError('CONFLICT', { resource: '验证器换绑申请' }),
  })
  return value.requestId === requestId &&
    value.expiresAt > (yield* currentInstant).epochMilliseconds
    ? value
    : null
})
