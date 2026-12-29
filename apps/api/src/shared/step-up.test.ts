import { assert, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { EnvService } from '#infra/env'
import { redisLayerStub } from '#testing/stubs/index'

import type { RequestContext } from './request-context.ts'
import { guardStepUp, issueProof, readChallenge } from './step-up.ts'

const ctx: RequestContext = {
  authMode: 'cookie',
  traceId: 'step-up',
  sessionId: 'test-session',
  ipAddress: null,
  userAgent: null,
  user: {
    id: 'test-actor',
    name: '复验测试',
    departmentId: null,
    email: null,
    isSuperAdmin: false,
    isDisabled: false,
    roles: [],
    twoFactorEnabled: false,
  },
}
const testLayer = Layer.merge(
  redisLayerStub(),
  EnvService.layer({
    NODE_ENV: 'test',
    ADMIN_ORIGIN: 'http://localhost:5173',
    APP_PUBLIC_URL: 'http://localhost:3000',
    BETTER_AUTH_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'test-secret-for-step-up-test-only',
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  }),
)

it.effect('复验凭证仅对同一接口生效，五分钟内重复使用不会续期', () =>
  Effect.gen(function* () {
    const check = (stepUpProof?: string) =>
      guardStepUp({ ...ctx, stepUpProof }, 'required', ['admin', 'roles', 'update'], { id: 1 })
    const error = yield* Effect.flip(check())
    assert.strictEqual(error.code, 'STEP_UP_REQUIRED')
    const { ticket } = yield* readChallenge(ctx, error.stepUp!.challenge)
    const { proof } = yield* issueProof(ctx, ticket)
    yield* TestClock.adjust('299 seconds')
    yield* check(proof)
    yield* TestClock.adjust('1 second')
    assert.strictEqual((yield* Effect.flip(check(proof))).code, 'STEP_UP_REQUIRED')
  }).pipe(Effect.provide(testLayer)),
)

it.effect('强验证不允许未绑定账号使用密码，挑战与单次凭证到期后均拒绝', () =>
  Effect.gen(function* () {
    const check = (stepUpProof?: string) =>
      guardStepUp({ ...ctx, stepUpProof }, 'mfa', ['admin', 'example', 'publish'], { id: 1 })
    const error = yield* Effect.flip(check())
    assert.strictEqual(error.stepUp?.method, 'passkey')
    const challenge = error.stepUp!.challenge
    const { ticket } = yield* readChallenge(ctx, challenge)
    const { proof } = yield* issueProof(ctx, ticket)
    yield* TestClock.adjust('60 seconds')
    assert.strictEqual((yield* Effect.flip(check(proof))).code, 'STEP_UP_REQUIRED')
    yield* TestClock.adjust('120 seconds')
    assert.strictEqual((yield* Effect.flip(readChallenge(ctx, challenge))).code, 'STEP_UP_INVALID')
  }).pipe(Effect.provide(testLayer)),
)

it.effect('无密码托管账号使用通行密钥或动态码，复验挑战不能跨托管状态使用', () =>
  Effect.gen(function* () {
    for (const enrolled of [false, true]) {
      const managed = {
        ...ctx,
        user: { ...ctx.user!, enterpriseManaged: true, twoFactorEnabled: enrolled },
      }
      const error = yield* Effect.flip(
        guardStepUp(managed, 'required', ['admin', 'users', 'assignRoles'], {}),
      )
      assert.strictEqual(error.stepUp?.method, enrolled ? 'totp' : 'passkey')
      const challenge = error.stepUp!.challenge
      assert.isTrue((yield* readChallenge(managed, challenge)).ticket.managed)
      assert.strictEqual(
        (yield* Effect.flip(
          readChallenge(
            { ...managed, user: { ...managed.user, enterpriseManaged: false } },
            challenge,
          ),
        )).code,
        'STEP_UP_INVALID',
      )
    }
  }).pipe(Effect.provide(testLayer)),
)
