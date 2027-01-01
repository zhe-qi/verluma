import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, type TestContext } from 'vitest'

import { openLedger } from './ledger.ts'
import { charge, maximumCharge, money, type Platform } from './models.ts'

async function temporaryLedger(onTestFinished: TestContext['onTestFinished']) {
  const root = await mkdtemp(join(tmpdir(), 'context-ledger-'))
  const path = join(root, 'usage.sqlite')
  const connections: ReturnType<typeof openLedger>[] = []
  onTestFinished(async () => {
    for (const ledger of connections) {
      ledger.close()
    }
    await rm(root, { recursive: true, force: true })
  })
  return (caps: Partial<Record<Platform, string>>) => {
    const ledger = openLedger(path, caps)
    connections.push(ledger)
    return ledger
  }
}

it('并发连接先预留，重开账本不重置，余额和两个平台上限不能互借', async ({ onTestFinished }) => {
  const open = await temporaryLedger(onTestFinished)
  const caps = { deepseek: '20', siliconflow: '0.01' }
  const first = open(caps)
  const next = open(caps)
  const max = maximumCharge('generate', 1)
  expect(() => first.reserve('generate', max)).toThrow('模型预算')
  first.confirmDeepSeek('3.000000009')
  const ticket = first.reserve('generate', max)
  expect(() => next.reserve('generate', max)).toThrow('模型预算')
  const embed = next.reserve('embed', maximumCharge('embed', 1))
  expect(() => first.reserve('rerank', maximumCharge('rerank', 1))).toThrow('模型预算')
  embed.fail(402, true)
  expect(() => next.reserve('embed', 1n)).toThrow('模型预算')
  const usage = { input: 1500, cached: 500, output: 20 }
  const cost = charge('generate', usage)
  expect(money(cost)).toBe('0.00218')
  ticket.finish(usage, cost)
  expect(() => ticket.finish(usage, cost)).toThrow('模型预算')
  next.confirmDeepSeek('100')
  expect(next.report().platforms[0]).toMatchObject({ available: '3', remaining: '2.99782' })
  expect(next.report().platforms[1]).toMatchObject({ outstanding: '0.00917504', paused: true })
  const reopened = open({ deepseek: '50', siliconflow: '50' })
  expect(reopened.report()).toEqual(first.report())
})

it('单平台重开共用账本只收紧自身上限，不继承另一平台的授权', async ({ onTestFinished }) => {
  const open = await temporaryLedger(onTestFinished)
  const caps = { deepseek: '20', siliconflow: '20' }
  const shared = open(caps)
  shared.confirmDeepSeek('10')
  shared.reserve('embed', maximumCharge('embed', 1)).fail(503, false)
  const before = shared.report().platforms[1]
  const generator = open({ deepseek: '8' })
  expect(() => generator.reserve('embed', 1n)).toThrow('模型预算')
  expect(() => generator.reserve('rerank', 1n)).toThrow('模型预算')
  expect(generator.report().models).toEqual([])
  expect(shared.report().platforms[1]).toEqual(before)
  expect(shared.report().platforms[0]).toMatchObject({ ceiling: '8', available: '8' })
  generator.reserve('generate', maximumCharge('generate', 1)).fail(0, false)
  const retrieval = open({ siliconflow: '20' })
  expect(() => retrieval.confirmDeepSeek('1')).toThrow('模型预算')
  expect(() => retrieval.reserve('generate', 1n)).toThrow('模型预算')
  const reopened = open(caps)
  expect(reopened.report().platforms[0]).toMatchObject({
    ceiling: '8',
    available: '8',
    outstanding: '2.105344',
    balanceChecks: 1,
  })
  expect(reopened.report().platforms[1]).toEqual(before)
  expect(() => retrieval.reserve('rerank', maximumCharge('rerank', 2))).not.toThrow()
})

it('仅按打开时显式给出的平台授权，随后配置变化不改变权限', async ({ onTestFinished }) => {
  const open = await temporaryLedger(onTestFinished)
  const caps: Partial<Record<Platform, string>> = { deepseek: '10' }
  const generator = open(caps)
  const retrieval = open({ siliconflow: '20' })
  const none = open({})
  caps.siliconflow = '20'
  expect(generator.report().platforms.map((p) => p.platform)).toEqual(['deepseek'])
  expect(retrieval.report().platforms.map((p) => p.platform)).toEqual(['siliconflow'])
  expect(none.report()).toEqual({ platforms: [], models: [] })
  expect(() => generator.reserve('embed', 1n)).toThrow('模型预算')
  expect(() => generator.reserve('generate', 1n)).toThrow('模型预算')
  generator.confirmDeepSeek('10')
  expect(() => none.reserve('generate', 1n)).toThrow('模型预算')
  expect(() => none.reserve('rerank', 1n)).toThrow('模型预算')
  expect(() => generator.reserve('generate', maximumCharge('generate', 1))).not.toThrow()
})

it('无效配置不部分收紧上限，显式零额度仍会持久停用所选平台', async ({ onTestFinished }) => {
  const open = await temporaryLedger(onTestFinished)
  const caps = { deepseek: '20', siliconflow: '20' }
  const shared = open(caps)
  shared.confirmDeepSeek('10')
  const before = shared.report()
  expect(() => open({ deepseek: '1', siliconflow: '-1' })).toThrow('金额')
  expect(shared.report()).toEqual(before)
  open({ siliconflow: '0' })
  const reopened = open(caps)
  expect(reopened.report().platforms[0]).toEqual(before.platforms[0])
  expect(reopened.report().platforms[1]).toMatchObject({ ceiling: '0', available: '0' })
  expect(() => shared.reserve('embed', 1n)).toThrow('模型预算')
})
