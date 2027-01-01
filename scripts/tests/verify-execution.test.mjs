import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import { narrowSteps, verifySteps } from '../verify/execution.ts'
import { caseSummary, chooseCases, writeTestList } from '../verify/playwright.ts'
import { saveTask, snapshot, validResults } from '../verify/resume.ts'
import { e2eStep, mergeScenarios } from '../verify/selection.ts'
import { readSuites, runCheck } from '../verify/verify-report.ts'

vi.mock('../verify/verify-report.ts', async (original) => ({
  ...(await original()),
  runCheck: vi.fn(),
}))
vi.mock('../verify/resume.ts', async (original) => ({
  ...(await original()),
  saveTask: vi.fn(),
  snapshot: vi.fn(),
}))

const assistant = 'apps/admin/e2e/ai-assistant.spec.ts'
const locale = 'apps/admin/e2e/locale.spec.ts'
const source = 'apps/admin/src/features/context-engine/reader-catalog.tsx'
const catalog = { file: assistant, tags: ['@reader-catalog'], lines: [] }
const full = { file: locale, tags: [], lines: [] }
const setup = {
  project: 'setup',
  id: 'login',
  file: 'apps/admin/e2e/auth.setup.spec.ts',
  line: 2,
  tags: [],
  titles: ['准备'],
}
const reader = {
  project: 'chromium',
  file: assistant,
  id: 'reader',
  line: 10,
  tags: ['@reader-catalog', '@history'],
  titles: ['连续两问'],
}
const other = { ...reader, id: 'other', line: 11, tags: ['@history'], titles: ['相邻用例'] }
const english = { ...other, file: locale, id: 'locale', titles: ['切换语言', '英文'] }
const all = [setup, reader, other, english]
const event = (id, status = 'passed') => ({ id, status, durationMs: 3 })

it('标签与参数化用例取并集，整文件包含局部，混合清单保留项目和嵌套标题', () => {
  const history = { ...catalog, tags: ['@history'] }
  const combined = mergeScenarios([catalog, history, catalog, full])
  expect(e2eStep([catalog])).toContain('--grep')
  expect(e2eStep(combined)).toContain('--test-list')
  expect(mergeScenarios([...combined, { file: assistant, tags: [], lines: [] }])[0].tags).toEqual(
    [],
  )
  expect(chooseCases(all, combined).cases).toEqual([reader, other, english])
  const { cases } = chooseCases(all, [catalog, full])
  expect(cases).toEqual([reader, english])
  const temp = mkdtempSync(join(tmpdir(), 'verluma-list-'))
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }))
  const list = join(temp, 'tests')
  writeTestList(list, [setup, ...cases])
  expect(readFileSync(list, 'utf8').split('\n')).toEqual([
    '[setup] › auth.setup.spec.ts › 准备',
    '[chromium] › ai-assistant.spec.ts › 连续两问',
    '[chromium] › locale.spec.ts › 切换语言 › 英文',
  ])
  expect(chooseCases(all, [{ file: assistant, tags: [], lines: [11] }]).cases).toEqual([other])
  expect(() => chooseCases(all, [{ ...catalog, tags: ['@reader'] }])).toThrow('未注册')
  expect(() => chooseCases(all, [{ ...catalog, lines: [42] }])).toThrow('声明')
  expect(() => chooseCases([setup], [catalog])).toThrow('业务')
  expect(() => chooseCases([reader], [catalog])).toThrow('登录')
})

it('只登录、全跳过、中断、提前终止与多跑均不算通过，报告不保存标题或断言', () => {
  const login = event('login')
  expect(caseSummary([setup], [login]).complete).toBe(false)
  for (const status of ['failed', 'skipped', 'interrupted', 'timedOut']) {
    expect(caseSummary([setup, reader], [login, event(reader.id, status)]).complete).toBe(false)
  }
  const partial = caseSummary(all, [login, event(reader.id), event(other.id, 'interrupted')])
  expect(partial).toMatchObject({
    complete: false,
    business: 3,
    passed: 1,
    setupPassed: 1,
    interrupted: 1,
    notRun: 1,
  })
  expect(JSON.stringify(partial)).not.toContain('连续两问')
  expect(caseSummary([setup, reader], [login, event('reader'), event('other')]).complete).toBe(
    false,
  )
  expect(caseSummary([setup, reader], [login, event('reader')]).complete).toBe(true)
})

const state = { shared: '同一工作树和依赖', files: { [source]: '旧内容' } }
const target = { ...catalog, path: source, layer: 'e2e' }
const file = 'apps/admin/src/stores/tabs-store.test.ts'
const component = 'apps/admin/src/features/context-engine/reader-catalog.browser.test.tsx'
const steps = [
  ['arch'],
  ['test', file, 'new.test.ts'],
  ['--filter', '@verluma/admin', 'test:browser', component.slice('apps/admin/'.length)],
]

it('仅复跑失败、新目标和受影响项，任务外共享依赖改变时整批失效', () => {
  const prior = { passed: ['reader', 'locale', file, component], snapshot: state }
  const targets = [target, { ...target, file: component, layer: 'browser' }]
  const valid = validResults(prior, state, targets)
  expect(valid.test(reader)).toBe(true)
  expect(valid.test(other)).toBe(false)
  expect(narrowSteps(steps, valid, [])).toEqual([['arch'], ['test', 'new.test.ts']])
  const afterFix = validResults(prior, { ...state, files: { [source]: '新内容' } }, targets)
  expect(afterFix.test(english)).toBe(true)
  expect(afterFix.test(reader)).toBe(false)
  expect(narrowSteps(steps, afterFix, [])).toEqual([['arch'], ['test', 'new.test.ts'], steps[2]])
  for (const next of [null, { ...state, shared: '另一代理改动了依赖' }]) {
    const invalid = validResults(prior, next, targets)
    expect(invalid.test(english)).toBe(false)
    expect(narrowSteps(steps, invalid, [])).toEqual(steps)
  }
})

const options = { json: true, planned: false, scripts: false, collect: false, allowWide: false }
const result = {
  steps,
  targets: [target],
  notes: [],
  wide: [],
  e2e: [],
  notApplicable: [],
  deferred: [],
  unavailableTests: [],
}
const ok = { exitCode: 0, signal: null, durationMs: 12, cache: null }

it('整层扩大在第一步前停止，前置失败和中断保留全部未完成目标', async () => {
  snapshot.mockReturnValue(state)
  const wide = await verifySteps(
    { ...result, wide: [{ layer: 'unit', paths: [source] }] },
    [],
    [],
    options,
  )
  expect(wide).toMatchObject({ status: 'incomplete', executions: [], pending: steps })
  expect(runCheck).not.toHaveBeenCalled()
  runCheck.mockResolvedValueOnce({ ...ok, exitCode: 1 })
  expect(await verifySteps(result, [], [], options)).toMatchObject({
    status: 'failed',
    failedStep: 0,
    pending: steps,
  })
  runCheck
    .mockResolvedValueOnce(ok)
    .mockResolvedValueOnce({ ...ok, exitCode: null, signal: 'SIGINT' })
  expect(await verifySteps(result, [], [], options)).toMatchObject({
    status: 'interrupted',
    failedStep: 1,
    pending: steps.slice(1),
  })
})

it('组件加载失败、未收集、报告损坏、验证期间文件改变都不能复用', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'verluma-suites-'))
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }))
  const output = join(temp, 'report.json')
  const data = JSON.stringify({
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    testResults: [
      { name: resolve(component), status: 'passed', assertionResults: [{ status: 'passed' }] },
    ],
  })
  writeFileSync(output, data)
  expect(readSuites(output, [component, file])).toEqual([
    { file: component, status: 'passed' },
    { file, status: 'notRun' },
  ])
  const plan = { ...result, steps: [steps[2]] }
  const execute = async (content) => {
    runCheck.mockImplementationOnce(async (args) => {
      writeFileSync(args.at(-1).split('=')[1], content)
      return ok
    })
    return verifySteps(plan, [], [], options)
  }
  snapshot.mockReturnValue(state)
  expect((await execute('{')).status).toBe('incomplete')
  expect((await execute(data.replace('"numPassedTests":1', '"numPassedTests":0'))).status).toBe(
    'incomplete',
  )
  expect(saveTask.mock.lastCall[0].passed).toEqual([])
  expect((await execute(data.replace('"status":"passed"', '"status":"failed"'))).status).toBe(
    'incomplete',
  )
  snapshot.mockReturnValueOnce(state).mockReturnValueOnce({ ...state, shared: 'changed' })
  expect((await execute(data)).status).toBe('incomplete')
  expect(saveTask.mock.lastCall[0].passed).toEqual([])
})

it('通过与失败交错，续跑使用同一次收集的精确清单且再次登录', async () => {
  snapshot.mockReturnValue(state)
  const e2e = [catalog, full]
  const plan = { ...result, e2e, steps: [e2eStep(e2e)] }
  function collect() {
    runCheck.mockImplementationOnce(async (args, json, env) => {
      expect(args).toContain('--list')
      writeFileSync(env.VERLUMA_VERIFY_LIST, JSON.stringify(all))
      return ok
    })
  }
  collect()
  runCheck.mockImplementationOnce(async (args, json, env) => {
    writeFileSync(
      env.VERLUMA_VERIFY_RESULTS,
      [event('login'), event('reader'), event('locale', 'failed')]
        .map((e) => JSON.stringify(e))
        .join('\n'),
    )
    return { ...ok, exitCode: 1 }
  })
  const failed = await verifySteps(plan, [], [], options)
  expect(failed).toMatchObject({
    status: 'failed',
    e2eResults: { passed: 1, failed: 1 },
    rerun: ['pnpm', 'verify', '--resume', failed.task],
  })
  const previous = saveTask.mock.lastCall[0]
  expect(previous.passed).toEqual(['reader'])
  expect(previous.summary).toMatchObject({
    status: 'failed',
    collectionMs: 12,
    pendingSteps: 1,
    e2e: { passed: 1, failed: 1 },
  })
  expect(JSON.stringify(previous)).not.toContain('连续两问')
  collect()
  runCheck.mockImplementationOnce(async (args, json, env) => {
    const list = readFileSync(args[args.indexOf('--test-list') + 1], 'utf8')
    expect(list).toContain('[setup]')
    expect(list).toContain('切换语言')
    expect(list).not.toContain('连续两问')
    writeFileSync(
      env.VERLUMA_VERIFY_RESULTS,
      [event('login'), event('locale')].map((e) => JSON.stringify(e)).join('\n'),
    )
    return ok
  })
  const retry = await verifySteps(plan, [], [], { ...options, previous })
  expect(retry.collection.selected).toEqual([{ id: 'locale', file: locale, line: english.line }])
  expect(retry).toMatchObject({
    status: 'passed',
    coverageComplete: true,
    reused: ['reader'],
    e2eResults: { setupPassed: 1, business: 1, passed: 1 },
  })
})

it('未通过登录、报告出现其他用例或耗时无效时，不沿用任何页面结果', () => {
  for (const extra of [
    [],
    [event('login', 'failed')],
    [event('login'), event('other')],
    [{ ...event('login'), durationMs: -1 }],
  ]) {
    expect(caseSummary([setup, reader], [...extra, event('reader')])).toMatchObject({
      complete: false,
      reusable: false,
    })
  }
})

it('续跑只沿用核对过的后端纯逻辑，保留服务、未知用例和变化的输入', () => {
  const pure = 'apps/api/src/features/dicts/logic.test.ts'
  const service = 'apps/api/src/features/dicts/service.test.ts'
  const unknown = 'apps/api/src/features/auth/logic.test.ts'
  const prior = { passed: [pure, service, unknown], snapshot: state }
  const valid = validResults(prior, state, [])
  expect(narrowSteps([['test', ...prior.passed]], valid, [])).toEqual([['test', service, unknown]])
  for (const step of [['test'], ['test:scope', '--name-status0', '<changes>']]) {
    const reused = []
    expect(narrowSteps([step], valid, reused, () => [pure, service, 'new.test.ts'])).toEqual([
      ['test', service, 'new.test.ts'],
    ])
    expect(reused).toEqual([pure])
    expect(narrowSteps([step], valid, [], () => [service])).toEqual([step])
  }
  expect(validResults(prior, { ...state, shared: '环境改变' }, []).file(pure)).toBe(false)
  expect(
    validResults(prior, { ...state, files: { ...state.files, [pure]: '新断言' } }, [
      { path: pure, file: pure, layer: 'unit' },
    ]).file(pure),
  ).toBe(false)
  expect(validResults({ ...prior, passed: [] }, state, []).file(pure)).toBe(false)
})
