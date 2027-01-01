import { readFileSync } from 'node:fs'

import { expect, it } from 'vitest'

import { projectTemplateFile } from '../dev/template-project.ts'
import {
  checkGuideConventions,
  checkGuideExamples,
  checkOperationSpans,
} from '../verify/agent-check.ts'

it('按真实 API 和管理台类型检查独立示例，将多个错误定位到原文行列', () => {
  const source = [
    '# 示例',
    '```ts api',
    "import { tupleKey } from '#shared/tuple-key'",
    "tupleKey('task', 3)",
    '```',
    '',
    '```typescript admin',
    "import { orpcClient } from '@/lib/orpc'",
    "export const load = () => orpcClient.users.list({ page: 1, pageSize: '20' })",
    '```',
    '```ts api',
    "tupleKey('task', 'create')",
    '```',
  ].join('\r\n')
  expect(() => checkGuideExamples([{ file: 'guide.md', source }])).toThrow(
    /guide\.md:4:18 TS2345[\s\S]*guide\.md:9:\d+ TS2322[\s\S]*guide\.md:12:1 TS2304/,
  )
})

it('片段仍检查语法，跳过伪代码和其他围栏中的嵌套示意', () => {
  const source = [
    '````markdown',
    '```ts',
    '```',
    '````',
    '```ts pseudo',
    '如果条件满足 → 保存',
    '```',
    '~~~ts fragment',
    'const result =',
    '~~~',
  ].join('\n')
  expect(() => checkGuideExamples([{ file: 'guide.md', source }])).toThrow(
    /^guide\.md:9:\d+ TS1109 /,
  )
})

it.each(['ts', 'ts typo', 'ts api extra', 'tsx'])('拒绝缺失或无效的分类 %s', (tag) => {
  const source = '# 标题\n```' + tag + '\nconst x = 1\n```'
  expect(() => checkGuideExamples([{ file: 'guide.md', source }])).toThrow(/guide\.md:2 .*须标注/)
})

it('管理台支持 TSX 完整示例和依赖页面上下文的片段', () => {
  const source = [
    '```tsx admin',
    'export const heading = <h1>用户</h1>',
    '```',
    '```tsx fragment',
    '<EditorDialog ai={ai} />',
    '```',
    '```ts pseudo',
    '校验 → 保存',
    '```',
  ].join('\n')
  expect(checkGuideExamples([{ file: 'guide.md', source }])).toEqual({
    api: 0,
    admin: 1,
    fragment: 1,
    pseudo: 1,
  })
})

it('裁剪 AI 后移除订单片段，核心示例仍通过类型检查', () => {
  const guides = [
    'docs/ai-workflow.md',
    '.agents/skills/new-vertical-slice/SKILL.md',
    '.agents/skills/admin-crud-page/SKILL.md',
  ]
  const documents = guides.map((file) => ({
    file,
    source: projectTemplateFile(file, readFileSync(file), new Set()).toString('utf8'),
  }))
  expect(checkGuideExamples(documents)).toEqual({ api: 2, admin: 1, fragment: 0, pseudo: 0 })
})

it.each([true, false])('模板投影后仅检查已安装的技能，AI 安装状态为 %s', (ai) => {
  const selected = new Set(ai ? ['ai'] : [])
  const loaded = new Set()
  const load = (file) => {
    loaded.add(file)
    return projectTemplateFile(file, readFileSync(file), selected)
      .toString('utf8')
      .replaceAll('[验证约定]', '[本次检查范围]')
      .replaceAll('\n', '\r\n')
  }
  const names = checkGuideConventions(load, ai)
  expect(loaded.has('.agents/skills/extend-ai-capability/SKILL.md')).toBe(ai)
  expect(names).toContain('admin-crud-page')
})

it.each([
  ['AGENTS.md', 'authz:sync', 'authz:validate', /AGENTS\.md#模块边界 .*authz:sync/],
  ['AGENTS.md', '--changed --plan', '--changed --quick', /AGENTS\.md#验证 .*--plan/],
  [
    'enable-multi-tenant',
    '#核心工程约定',
    '#模块边界',
    /enable-multi-tenant.*AGENTS\.md#核心工程约定/,
  ],
  [
    'admin-crud-page',
    'apps/admin/AGENTS.md#技术栈与核心约束',
    'AGENTS.md#核心工程约定',
    /admin-crud-page.*apps\/admin\/AGENTS\.md/,
  ],
  [
    'extend-ai-capability',
    '#业务数据助手与文件',
    '#数据库与迁移边界',
    /extend-ai-capability.*security\.md#业务数据助手与文件/,
  ],
  ['debug-runtime', 'pnpm run doctor', 'pnpm run stale', /debug-runtime.*根脚本 stale/],
  [
    'safe-db-migration',
    'db:comments:check',
    'db:comments:stale',
    /safe-db-migration.*db:comments:stale/,
  ],
  [
    'apps/admin/package.json',
    'i18n:compile',
    'i18n:build',
    /apps\/admin\/package\.json 缺少脚本 i18n:compile/,
  ],
  [
    'AGENTS.md',
    'apps/api/node_modules/effect/AGENTS.md',
    'node_modules/effect/AGENTS.md',
    /AGENTS\.md#核心工程约定 .*apps\/api/,
  ],
])('%s 拒绝将 %s 改为 %s', (name, from, to, error) => {
  const target = name.includes('.') ? name : '.agents/skills/' + name + '/SKILL.md'
  const load = (file) => {
    const source = readFileSync(file, 'utf8')
    return file === target ? source.replaceAll(from, to) : source
  }
  expect(() => checkGuideConventions(load, true)).toThrow(error)
})

it('示例与注释中的链接不能代替任务正文的验证入口', () => {
  const load = (file) => {
    const source = readFileSync(file, 'utf8')
    if (!file.includes('/debug-runtime/')) {
      return source
    }
    const link = '[验证](../../../AGENTS.md#验证)'
    return (
      source.replace('#验证', '#模块边界') + '\n~~~md\n' + link + '\n~~~\n<!-- ' + link + ' -->'
    )
  }
  expect(() => checkGuideConventions(load, true)).toThrow(/debug-runtime.*AGENTS\.md#验证/)
})

it.each(['运行 `authz:sync`', '运行 `pnpm check:ci`', '```bash\n  pnpm run check:ci\n```'])(
  '已有正确章节链接时仍拒绝冲突步骤 %s',
  (step) => {
    const load = (file) =>
      readFileSync(file, 'utf8') + (file.includes('/new-vertical-slice/') ? '\n' + step : '')
    expect(() => checkGuideConventions(load, true)).toThrow(
      /new-vertical-slice.*(?:authz:sync|check:ci)/,
    )
  },
)

it('按路由调用解析别名、转出和转发，只要求对外操作提供静态追踪名', () => {
  const dir = 'apps/api/src/features/span-probe/'
  const router = dir + 'router.ts'
  const check = (implementation, invocation = 'call()') =>
    checkOperationSpans(
      [router],
      [
        [
          router,
          `import { read as call } from './service.ts'
        export function* route() { return yield* ${invocation} }`,
        ],
        [dir + 'service.ts', "export { read } from './queries.ts'"],
        [
          dir + 'queries.ts',
          `import { Effect as E } from 'effect'
        const helper = E.fnUntraced(function* () { return yield* E.succeed(1) })
        export const convert = (n: number) => n + 1
        const query = ${implementation}
        export const read = () => query()`,
        ],
      ],
    )
  expect(check("E.fn('probe.read')(helper)")).toBe(1)
  expect(check("() => helper().pipe(E.withSpan('probe.read'))")).toBe(1)
  expect(check("E.fn('probe.read')(helper)", '(call()).pipe(transform)')).toBe(1)
  expect(check("() => (E.succeed(1).pipe(E.withSpan('probe.read')))")).toBe(1)
  expect(() => check('helper', 'call().pipe(transform)')).toThrow(/router.ts:2 call 需要具名/)
  expect(() => check('helper', '(call() as Task)')).toThrow(/router.ts:2 call 需要具名/)
  for (const operation of [
    'helper',
    '() => E.gen(function* () { return yield* helper() })',
    "E.fn('read')(helper)",
    'E.fn(dynamic)(helper)',
    "fake.fn('probe.read')(helper)",
  ]) {
    expect(() => check(operation)).toThrow(/router.ts:2 call 需要具名/)
  }
})
