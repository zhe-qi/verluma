import { expect, it } from 'vitest'

import { createPageRegistry } from './page-registry'

it('活动表单按路径和实例定位，存在冲突时拒绝，卸载旧实例不影响新实例', () => {
  const pages = createPageRegistry<object>()
  const first = {}
  const second = {}
  const release = pages.register('/dicts', first)
  expect(pages.current('/dicts')).toBe(first)
  pages.register('/params', first)
  const releaseSecond = pages.register('/dicts', second)
  expect(pages.current('/dicts')).toBeUndefined()
  expect(pages.current('/params')).toBe(first)
  release()
  expect(pages.current('/dicts')).toBe(second)
  releaseSecond()
  expect(pages.current('/dicts')).toBeUndefined()
  pages.register('/dicts', first)
  release()
  expect(pages.current('/dicts')).toBe(first)
})
