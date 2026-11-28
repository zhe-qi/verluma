import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'

import { hashPasswordEffect, verifyPasswordEffect } from './password.ts'

const PASSWORD = 'VerlumaAdmin!2026'

describe('shared/password（Better Auth 兼容 scrypt 凭据哈希）', () => {
  it.effect('生成的哈希格式为 salt:derivedKey，且正确密码校验通过', () =>
    Effect.gen(function* () {
      const hash = yield* hashPasswordEffect(PASSWORD)
      const [salt, derivedKey] = hash.split(':')

      assert.match(salt ?? '', /^[a-f0-9]{32}$/)
      assert.match(derivedKey ?? '', /^[a-f0-9]{128}$/)
      assert.isTrue(yield* verifyPasswordEffect(PASSWORD, hash))
    }),
  )

  it.effect('错误密码校验失败', () =>
    Effect.gen(function* () {
      const hash = yield* hashPasswordEffect(PASSWORD)

      assert.isFalse(yield* verifyPasswordEffect(`${PASSWORD}!`, hash))
      assert.isFalse(yield* verifyPasswordEffect('', hash))
    }),
  )

  it.effect('同一密码每次生成不同盐与哈希', () =>
    Effect.gen(function* () {
      const first = yield* hashPasswordEffect(PASSWORD)
      const second = yield* hashPasswordEffect(PASSWORD)

      assert.notStrictEqual(first, second)
      assert.isTrue(yield* verifyPasswordEffect(PASSWORD, first))
      assert.isTrue(yield* verifyPasswordEffect(PASSWORD, second))
    }),
  )

  it.effect('畸形哈希以 INTERNAL_SERVER_ERROR fail-closed 而非静默放行', () =>
    Effect.gen(function* () {
      const malformed = ['', 'no-separator', ':missing-salt', 'missing-key:']

      for (const storedHash of malformed) {
        const error = yield* Effect.flip(verifyPasswordEffect(PASSWORD, storedHash))
        assert.strictEqual(error.code, 'INTERNAL_SERVER_ERROR')
      }
    }),
  )

  it.effect('NFKC 归一化让全角与半角密码互相校验', () =>
    Effect.gen(function* () {
      const fullWidth = 'ｐａｓｓｗｏｒｄ'
      const ascii = 'password'

      const hashFromFullWidth = yield* hashPasswordEffect(fullWidth)
      assert.isTrue(yield* verifyPasswordEffect(ascii, hashFromFullWidth))

      const hashFromAscii = yield* hashPasswordEffect(ascii)
      assert.isTrue(yield* verifyPasswordEffect(fullWidth, hashFromAscii))
    }),
  )
})
