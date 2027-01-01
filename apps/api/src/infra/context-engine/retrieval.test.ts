import { Effect } from 'effect'
import { expect, it, vi } from 'vitest'
import { ZodError } from 'zod'

import { localRetrieval, scoreRetrieval } from './retrieval.ts'

it('自定义评分器和本机进程共用结果约束，拒绝缺项、超项、空槽和非有限分数', async () => {
  const malformed = [[1], [1, 2, 3], [Number.NaN, 1], [1, Infinity], Array<number>(2)]
  const results = await Promise.all(
    malformed.map((scores) =>
      Effect.runPromise(
        Effect.flip(scoreRetrieval(async () => scores, '问题', ['甲', '乙'], undefined)),
      ),
    ),
  )
  expect(results).toEqual(malformed.map(() => 'unavailable'))
  const scores = [2, 1]
  const copy = await Effect.runPromise(
    scoreRetrieval(async () => scores, '问题', ['甲', '乙'], undefined),
  )
  scores[0] = 0
  expect(copy).toEqual([2, 1])
})

it('共享截止时间耗尽时不调评分器，执行中超时则中止正在等待的调用', async () => {
  const unused = vi.fn<() => Promise<number[]>>(async () => [1])
  await expect(
    Effect.runPromise(Effect.flip(scoreRetrieval(unused, '问题', ['甲'], performance.now()))),
  ).resolves.toBe('budget')
  expect(unused).not.toHaveBeenCalled()
  const aborted = vi.fn<() => void>()
  const action = scoreRetrieval(
    (_query, _documents, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted()
            reject(new Error('已取消'))
          },
          { once: true },
        )
      }),
    '问题',
    ['甲'],
    performance.now() + 80,
  )
  await expect(Effect.runPromise(Effect.flip(action))).resolves.toBe('timeout')
  expect(aborted).toHaveBeenCalledOnce()
})

it('本机进程配置保留旧默认值，校验加权融合参数和绝对路径', () => {
  expect(localRetrieval('{}')).toMatchObject({ capacity: 96, fusion: 'rrf', lexicalWeight: 0.5 })
  expect(localRetrieval('{"fusion":"normalized","lexicalWeight":0.6}')).toMatchObject({
    fusion: 'normalized',
    lexicalWeight: 0.6,
  })
  for (const config of [
    { lexicalWeight: -1 },
    { lexicalWeight: 2 },
    { fusion: 'sum' },
    { tantivy: 'relative' },
  ]) {
    expect(() => localRetrieval(JSON.stringify(config))).toThrow(ZodError)
  }
})
