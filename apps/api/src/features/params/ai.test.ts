import { assert, it } from '@effect/vitest'

import { createAiCapabilityRegistry } from '#shared/ai-capabilities'

import { createAiCapabilities } from './ai.ts'

it('参数模型投影只保留明确公开的值，仍受字段脱敏策略约束', () => {
  const tool = createAiCapabilityRegistry([createAiCapabilities()]).getReadTool('queryParams')!
  const items: { key: string; value: string; isPublic?: boolean }[] = [
    { key: 'private', isPublic: false, value: 'secret' },
    { key: 'unknown', value: 'secret' },
    { key: 'public', isPublic: true, value: 'visible' },
  ]
  const expected = [
    { key: 'private', value: '[REDACTED_PRIVATE_PARAM]' },
    { key: 'unknown', value: '[REDACTED_PRIVATE_PARAM]' },
    { key: 'public', value: 'visible' },
  ]
  assert.deepEqual(tool.projectForModel({ items }, new Set()).value, { items: expected })
  for (const [index, item] of items.entries()) {
    assert.deepEqual(tool.projectForModel(item, new Set()).value, expected[index])
    assert.deepEqual(tool.projectForModel(item, new Set(['value'])).value, { key: item.key })
  }
})
