import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { beforeAll, expect, it, onTestFinished } from 'vitest'

import { readDomainIndex } from '@verluma/registry-plugin'

import { readMatrixChanges, uiChecks } from '../verify/ci.mjs'
import { workload } from '../verify/execution.ts'
import { plan } from '../verify/verify.ts'

let index
beforeAll(async () => {
  index = await readDomainIndex(process.cwd())
})
const changes = (paths) => paths.map((path) => ({ path, status: 'M' }))
const select = (paths, options) => plan(changes(paths), index, options)
const admin = 'apps/admin/'
const features = admin + 'src/features/'
const reader = features + 'context-engine/reader-catalog.tsx'
const chat = features + 'ai/chat-messages.tsx'
const service = 'apps/api/src/features/ai/ai.service.ts'
const assistant = admin + 'e2e/ai-assistant.spec.ts'
const locale = admin + 'messages/zh-CN.json'
const evidence = features + 'context-engine/step-evidence.tsx'
const tabs = admin + 'src/stores/tabs-store.ts'
const browser = (path) => path.replace('.tsx', '.browser.test.tsx')

// 旧日志的 41 条输入。只重放规划，不以历史数量冒充当前的执行结果。
const sample = [
  'apps/admin/e2e/ai-assistant.spec.ts',
  'apps/admin/messages/en.json',
  'apps/admin/messages/zh-CN.json',
  'apps/admin/src/features/ai/assistant-thread.tsx',
  'apps/admin/src/features/ai/chat-messages.browser.test.tsx',
  'apps/admin/src/features/ai/chat-messages.tsx',
  'apps/admin/src/features/context-engine/document-answer.tsx',
  'apps/admin/src/features/context-engine/reader-catalog.browser.test.tsx',
  'apps/admin/src/features/context-engine/reader-catalog.tsx',
  'apps/api/src/features/ai-runs/logic.test.ts',
  'apps/api/src/features/ai-runs/logic.ts',
  'apps/api/src/features/ai-runs/receipts.test.ts',
  'apps/api/src/features/ai/ai.logic.test.ts',
  'apps/api/src/features/ai/ai.logic.ts',
  'apps/api/src/features/ai/ai.service.ts',
  'apps/api/src/features/ai/logic.property.test.ts',
  'apps/api/src/features/ai/logic.ts',
  'apps/api/src/features/ai/repo.ts',
  'apps/api/src/features/ai/service.ts',
  'apps/api/src/features/context-engine/ai.logic.ts',
  'apps/api/src/features/context-engine/ai.test.ts',
  'apps/api/src/features/context-engine/ai.ts',
  'apps/api/src/features/context-engine/reader.service.test.ts',
  'apps/api/src/features/context-engine/repo.ts',
  'apps/api/src/features/context-engine/router.ts',
  'apps/api/src/features/context-engine/service.ts',
  'apps/api/src/features/exports/ai.ts',
  'apps/api/src/features/proposals/repo.ts',
  'apps/api/src/features/proposals/service.ts',
  'apps/api/src/http/ai-stream-output.test.ts',
  'apps/api/src/http/ai-stream-output.ts',
  'apps/api/src/http/ai-tools.ts',
  'apps/api/src/http/plugins/ai.plugin.test.ts',
  'apps/api/src/http/plugins/ai.plugin.ts',
  'apps/api/src/shared/ai/dialogue.ts',
  'apps/api/src/shared/ai/document-goal.ts',
  'apps/api/src/shared/ai/task-target.ts',
  'libs/contract/src/domains/ai/schema.ts',
  'libs/contract/src/domains/context-engine/admin.ts',
  'libs/contract/src/domains/context-engine/schema.test.ts',
  'libs/contract/src/domains/context-engine/schema.ts',
]
it('同一批输入保留五个单测模块和交接，助手整文件覆盖局部标签，业务范围与并行原生改动分开', () => {
  expect(sample).toHaveLength(41)
  const result = select(sample)
  expect(result.scope).toEqual({
    all: false,
    modules: ['ai', 'context-engine', 'exports', 'external', 'proposals'],
    widePaths: [],
  })
  expect(result.e2e).toEqual(
    expect.arrayContaining([
      { file: assistant, lines: [], tags: [] },
      { file: admin + 'e2e/locale.spec.ts', lines: [], tags: [] },
      { file: admin + 'e2e/ai-dict-run.spec.ts', lines: [], tags: ['@step-evidence'] },
    ]),
  )
  expect(result.e2e).toHaveLength(3)
  expect(result.steps.flat()).not.toContain('cargo')
  expect(result.steps.flat()).not.toContain('@verluma/excelize')
  expect(result.steps.filter((args) => args.includes('test:e2e'))).toEqual([
    ['--filter', '@verluma/admin', 'test:e2e', '--test-list', '<test-list>'],
  ])
  const temp = 'apps/admin/.tanstack/tmp/12345678-' + 'f'.repeat(32)
  expect(select([...sample, temp]).scope).toMatchObject({ all: true, widePaths: [temp] })
})

it('同名单测、直接测试和后端消费者不误选界面，跨层事件明确补选', () => {
  expect(select([]).steps).toEqual([])
  expect(select(['AGENTS.md']).steps).toEqual([
    ['exec', 'node', 'scripts/verify/agent-check.ts', '--guides-only'],
  ])
  for (const quick of [true, false]) {
    const target = select([tabs], { quick })
    expect(target.steps).toContainEqual(['test', tabs.replace('.ts', '.test.ts')])
    expect(target.wide).toEqual([])
    expect(select([browser(chat)], { quick })).toMatchObject({
      browser: [browser(chat)],
      e2e: [],
      units: [],
    })
  }
  const ai = select([service])
  expect(ai).toMatchObject({ browser: [], e2e: [], fallbackPaths: [] })
  expect(ai.units).toEqual(
    expect.arrayContaining([
      'apps/api/src/features/ai/service.test.ts',
      'apps/api/src/http/plugins/ai.plugin.test.ts',
      'apps/api/src/features/ai-runs/receipts.test.ts',
    ]),
  )
  const stream = select(['apps/api/src/http/ai-stream-output.ts'])
  expect(stream.browser).toContain(browser(chat))
  expect(stream.e2e[0].tags).toContain('@stream')
  const user = select(['apps/api/src/features/users/service.ts'])
  expect(user.units).toEqual(
    expect.arrayContaining([
      'apps/api/src/features/roles/service.test.ts',
      'apps/api/src/features/departments/user-authz-escalation.test.ts',
      'apps/api/src/features/departments/user-management-concurrency.test.ts',
      'apps/api/src/features/system-closed-loop.test.ts',
    ]),
  )
})

it('目录、聊天与核验保留真实交接，常规与快速模式均按来源合并', () => {
  expect(select([reader])).toMatchObject({
    domains: ['context-engine'],
    browser: [browser(reader)],
    units: [],
    e2e: [{ file: assistant, tags: ['@reader-catalog'] }],
  })
  const both = select([evidence, reader])
  expect(both.domains).toEqual(expect.arrayContaining(['ai', 'context-engine']))
  expect(both.browser).toContain(features + 'ai/receipts.browser.test.tsx')
  expect(both.e2e).toHaveLength(2)
  const single = select([chat])
  const mixed = select([chat, locale])
  expect(mixed.browser).toContain(browser(chat))
  expect(mixed.browser).toEqual(single.browser)
  expect(mixed.e2e).toEqual([
    ...single.e2e,
    { file: admin + 'e2e/locale.spec.ts', lines: [], tags: [] },
  ])
  expect(mixed.units).toContain(admin + 'src/lib/messages.test.ts')
  const quick = select([chat, locale, 'AGENTS.md', browser(reader)], { quick: true })
  expect(quick.browser).toEqual([browser(reader)])
  expect(quick.deferred.some((t) => t.file === browser(chat))).toBe(true)
  expect(quick.e2e.map((t) => t.file)).toEqual([admin + 'e2e/locale.spec.ts'])
  expect(quick.units).toContain(admin + 'src/lib/messages.test.ts')
  expect(select([chat], { quick: true, base: 'HEAD' }).e2e).toEqual(single.e2e)
  expect(plan([{ path: reader, status: 'D' }], index, { quick: true }).steps).toContainEqual([
    'check:static',
  ])
})

it('未知文件、公共入口与超过提醒线的流程有来源且不截断，局部工具不启动整层', () => {
  expect(select([admin + 'src/lib/plain-markdown.ts'])).toMatchObject({
    browser: [],
    wide: [],
    units: [admin + 'src/lib/plain-markdown.test.ts'],
  })
  const unknown = 'apps/api/src/server.ts'
  expect(select([unknown, tabs]).wide[0].paths).toEqual([unknown])
  const button = admin + 'src/components/ui/button.tsx'
  expect(select([button]).wide).toContainEqual(
    expect.objectContaining({ layer: 'browser', paths: [button] }),
  )
  const login = admin + 'e2e/auth.setup.spec.ts'
  const full = select([login])
  expect(full.e2e.length).toBeGreaterThan(10)
  expect(full.e2e.map((t) => t.file)).not.toContain(login)
  expect(workload(full, null)[0].paths).toEqual([login])
  expect(workload(select([chat]), 10)).toEqual([])
  expect(workload(select([chat]), 11)[0].paths).toEqual([chat])
})

it('PR 保留旧目录的所有界面目标，同时加入跨层补选，损坏清单回退全部', async () => {
  const files = changes([reader, service])
  const prior = plan(files, index, { local: false })
  expect(prior.e2e.map((t) => t.file)).toEqual(
    expect.arrayContaining([
      assistant,
      admin + 'e2e/ai-audit.spec.ts',
      admin + 'e2e/smoke.spec.ts',
    ]),
  )
  const steps = await uiChecks(files)
  for (const step of prior.steps.filter((args) => args[2]?.startsWith('test:'))) {
    expect(steps.flat()).toEqual(expect.arrayContaining(step))
  }
  expect((await uiChecks(changes(['apps/api/src/http/ai-stream-output.ts']))).flat()).toContain(
    'e2e/ai-assistant.spec.ts',
  )
  const dir = mkdtempSync(join(tmpdir(), 'verluma-invalid-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  for (const data of ['', 'M\0file', 'X\0file\0', 'D\0../file\0', 'R\0old\0new\0']) {
    writeFileSync(join(dir, 'changes'), data)
    // oxlint-disable-next-line no-await-in-loop -- 逐次覆盖同一个输入，核对每种损坏方式。
    expect(await readMatrixChanges(join(dir, 'changes'))).toBeUndefined()
  }
  expect(await uiChecks(undefined)).toEqual(
    ['test:browser', 'test:e2e'].map((task) => ['--filter', '@verluma/admin', task]),
  )
})

it('派生工程按生成绑定识别裁剪，完整工程缺少文件不会伪装成裁剪', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verluma-absent-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, admin, 'src/app/modules'), { recursive: true })
  const binding = join(cwd, admin, 'src/app/modules/context-engine.gen.ts')
  const run = (paths = [chat]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import {plan} from ' +
            JSON.stringify(new URL('../verify/verify.ts', import.meta.url).href) +
            ';console.log(JSON.stringify(plan(' +
            JSON.stringify(changes(paths)) +
            ',[])))',
        ],
        { cwd, encoding: 'utf8' },
      ),
    )
  writeFileSync(binding, "export * from './context-engine.absent.ts'")
  expect(run().notApplicable).toContain('@reader-catalog')
  const ai = join(cwd, admin, 'src/app/modules/ai.gen.ts')
  writeFileSync(ai, "export * from './ai.absent.ts'")
  expect(run([reader]).notApplicable).toContain(assistant)
  writeFileSync(ai, "export * from './ai.installed.ts'")
  writeFileSync(
    join(cwd, admin, 'src/app/modules/departments.gen.ts'),
    "export * from './departments.absent.ts'",
  )
  const servicePlan = run([service])
  expect(servicePlan.notApplicable).toContain('apps/api/src/http/plugins/ai.plugin.test.ts')
  expect(servicePlan.unavailableTests).toContain('apps/api/src/features/ai-runs/receipts.test.ts')
  writeFileSync(binding, "export * from './context-engine.installed.ts'")
  const missing = run()
  expect(missing.notApplicable).toEqual([])
  expect(missing.unavailableTests).toContain(assistant)
})
