import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'

import { evaluateTemplateTransition, normalizeTemplateCode } from './logic.ts'
import { transitionTemplateRecord } from './service.ts'

describe('_template 黄金垂直切片样板', () => {
  it('纯函数核心规范化编码并输出语义化 DU 跃迁决策', () => {
    assert.strictEqual(normalizeTemplateCode('  Demo_Item 01  '), 'demo_item-01')

    assert.deepStrictEqual(
      evaluateTemplateTransition({ code: '  Demo_01 ', status: 'draft' }, 'published'),
      {
        kind: 'allowed',
        next: { code: 'demo_01', status: 'published' },
      },
    )
    assert.deepStrictEqual(
      evaluateTemplateTransition({ code: '   ', status: 'draft' }, 'published'),
      {
        kind: 'empty_code',
      },
    )
    assert.deepStrictEqual(
      evaluateTemplateTransition({ code: 'demo_01', status: 'archived' }, 'published'),
      {
        kind: 'invalid_transition',
        from: 'archived',
        to: 'published',
      },
    )
  })

  it.effect('线性 Effect 编排穷尽收口核心 DU 并输出标准错误码', () =>
    Effect.gen(function* () {
      const published = yield* transitionTemplateRecord(
        { code: 'Demo_01', status: 'draft' },
        'published',
      )
      assert.deepStrictEqual(published, { code: 'demo_01', status: 'published' })

      const emptyErr = yield* Effect.flip(
        transitionTemplateRecord({ code: '   ', status: 'draft' }, 'published'),
      )
      assert.strictEqual(emptyErr.code, 'BAD_REQUEST')

      const conflictErr = yield* Effect.flip(
        transitionTemplateRecord({ code: 'demo_01', status: 'archived' }, 'published'),
      )
      assert.strictEqual(conflictErr.code, 'STATE_TRANSITION_CONFLICT')
    }),
  )
})
