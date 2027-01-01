import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { mutationCacheFile, mutationTargets, mutationTests } from '../codegen/mutation-scope.ts'

it('每个变异目标都能选到测试，行范围、属性测试和跨目录关联都生效', () => {
  const targets = mutationTargets()
  const features = 'apps/api/src/features'
  const scope = 'apps/api/src/shared/data-scope'
  const all = [...targets.keys()]
  expect(all.some((file) => /\.(test|d)\.ts$/.test(file))).toBe(false)
  expect(mutationTests(targets, all)).toContain('libs/contract/src/contracts.test.ts')
  expect(mutationTests(targets, [features + '/users/logic.ts:1-5'])).toEqual([
    features + '/users/logic.property.test.ts',
    features + '/users/logic.test.ts',
  ])
  expect(mutationTests(targets, [scope + '/plan.ts'])).toEqual([
    scope + '/plan.test.ts',
    scope + '/sql.property.test.ts',
    scope + '/sql.test.ts',
  ])
  expect(mutationTests(targets, [features + '/dashboard/ai.logic.ts'])).toContain(
    features + '/ai/logic.property.test.ts',
  )
  expect(() => mutationTests(targets, ['missing.ts'])).toThrow('不在变异范围')
  expect(() => mutationTests(new Map([['logic.ts', []]]), ['logic.ts'])).toThrow('未找到关联测试')
})

it('缓存按变异范围和测试内容隔离，目标顺序不影响复用', () => {
  const root = mkdtempSync(join(tmpdir(), 'verluma-mutation-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const test = join(root, 'logic.test.ts')
  const sources = ['logic.ts:1-5', 'plan.ts']
  writeFileSync(test, 'it("计票", check)')
  const cache = mutationCacheFile(sources, [test])
  expect(mutationCacheFile(sources.toReversed(), [test])).toBe(cache)
  expect(mutationCacheFile(['logic.ts:1-6', 'plan.ts'], [test])).not.toBe(cache)
  expect(mutationCacheFile(['plan.ts'], [test])).not.toBe(cache)
  writeFileSync(test, 'it.skip("计票", check)')
  expect(mutationCacheFile(sources, [test])).not.toBe(cache)
})
