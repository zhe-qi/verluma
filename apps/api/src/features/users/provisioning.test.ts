import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'

import { verifyPasswordEffect } from '#shared/password'

import { prepareUserProvisioning } from './provisioning.ts'

it.effect('开户准备规范化账号并生成可由登录校验的凭据哈希', () =>
  Effect.gen(function* () {
    const password = '  InitialPass#123  '
    const { user, credential } = yield* prepareUserProvisioning({
      username: '  New.User  ',
      email: '  NEW.User@verluma.dev  ',
      password,
    })
    assert.deepEqual(user, {
      username: 'new.user',
      displayUsername: 'new.user',
      email: 'new.user@verluma.dev',
      isSuperAdmin: false,
      mustChangePassword: true,
      emailVerified: false,
    })
    assert.strictEqual(credential.providerId, 'credential')
    assert.notStrictEqual(credential.password, password)
    assert.isTrue(yield* verifyPasswordEffect(password, credential.password))
    assert.isFalse(yield* verifyPasswordEffect(password.trim(), credential.password))
  }),
)
