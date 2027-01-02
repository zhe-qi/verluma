import { createHash } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import process from 'node:process'

const features = 'apps/api/src/features'
const scope = 'apps/api/src/shared/data-scope'
const contract = 'libs/contract/src/core'

// 只补充命名约定无法表达的关联。可选模块裁剪后不引用不存在的测试。
const related = new Map([
  ['_template/logic.ts', ['_template/template.test.ts', '_template/template.property.test.ts']],
  ['ai-runs/ai.logic.ts', ['ai-runs/clarification.test.ts']],
  ['ai-runs/logic.ts', ['ai-runs/selection.test.ts']],
  ['dashboard/ai.logic.ts', ['ai/logic.property.test.ts']],
  ['enterprise-identity/logic.ts', ['enterprise-identity/provisioning.test.ts']],
  ['proposals/logic.ts', ['proposals/service.test.ts', 'proposals/notice.test.ts']],
])

export function mutationTargets(cwd = process.cwd()) {
  const files = globSync(
    [
      `${features}/**/{logic,ai.logic,*.test}.ts`,
      `${scope}/{plan,*.test}.ts`,
      `${contract}/**/*.ts`,
      'libs/contract/src/contracts*.test.ts',
    ],
    { cwd },
  )
    .map((file) => file.replaceAll('\\', '/'))
    .sort()
  const tests = files.filter((file) => file.endsWith('.test.ts'))
  const targets = new Map<string, string[]>()
  for (const file of files) {
    if (file.endsWith('.test.ts') || file.endsWith('.d.ts')) {
      continue
    }
    const dir = posix.dirname(file)
    if (file.startsWith(contract + '/')) {
      targets.set(
        file,
        tests.filter((test) => test.startsWith('libs/contract/')),
      )
    } else if (dir === scope) {
      targets.set(
        file,
        tests.filter((test) => test.startsWith(scope + '/')),
      )
    } else {
      const extra = related.get(file.slice(features.length + 1)) ?? []
      targets.set(
        file,
        tests.filter(
          (test) =>
            (posix.dirname(test) === dir &&
              /^(?:ai\.)?logic(?:\.property)?\.test\.ts$/.test(posix.basename(test))) ||
            extra.includes(test.slice(features.length + 1)),
        ),
      )
    }
  }
  return targets
}

export function mutationTests(targets: Map<string, string[]>, sources: string[]) {
  const tests = new Set<string>()
  for (const source of sources) {
    const file = source.replace(/:\d+(?::\d+)?-\d+(?::\d+)?$/, '')
    const matches = targets.get(file)
    if (!matches) {
      throw new Error(`不在变异范围内或文件不存在：${source}`)
    }
    if (!matches.length) {
      throw new Error(`未找到关联测试，请补充选测映射：${file}`)
    }
    for (const test of matches) {
      tests.add(test)
    }
  }
  return [...tests].sort()
}

// Stryker 会把范围外的历史结果合并进报告，甚至可能复用已跳过测试的检出结果。
// 仅在变异范围、选中的测试及运行配置相同时复用，由 Stryker 继续比较源码差异。
export function mutationCacheFile(sources: string[], tests: string[]) {
  const hash = createHash('sha256').update(JSON.stringify(sources.toSorted()))
  for (const file of [
    'stryker.config.mjs',
    'scripts/codegen/mutation.vitest.mjs',
    'pnpm-lock.yaml',
    ...tests,
  ]) {
    hash.update(file).update('\0').update(readFileSync(file)).update('\0')
  }
  return `reports/stryker-incremental/${hash.digest('hex')}.json`
}
