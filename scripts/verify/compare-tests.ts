import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import process from 'node:process'

import { parseSync } from 'vite-plus'
import { createVitest, type TestSpecification, type Vitest } from 'vitest/node'

const projectPath = (file: string) => relative(process.cwd(), file).replaceAll('\\', '/')
const files = (specs: TestSpecification[]) => new Set(specs.map((s) => projectPath(s.moduleId)))

const byPath = (left: string, right: string) => left.localeCompare(right, 'en')

function compare(
  plan: Set<string>,
  related: Set<string>,
  fallback: Set<string>,
  pr: Set<string> | null,
) {
  // 无依赖记录、上次失败等原因会使 Vitest 无条件选中测试，不能据此推断有依赖。
  const matches = related.difference(fallback)
  const comparable = plan.difference(fallback)
  return {
    unconditional: fallback.size,
    outsidePrPlan: pr ? [...matches.difference(pr)].sort(byPath) : null,
    comparableInPlan: comparable.size,
    matches: matches.size,
    outsidePlan: [...matches.difference(plan)].sort(byPath),
    onlyInPlan: [...comparable.difference(matches)].sort(byPath),
  }
}

async function relatedTo(
  vitest: Vitest,
  planned: Set<string>,
  paths: string[],
  pr: Set<string> | null,
) {
  const select = async (input: string[]) => {
    vitest.config.related = input
    return files(await vitest.getRelevantTestSpecifications())
  }
  const fallback = await select([resolve('verluma-probe-' + randomUUID())])
  return compare(planned, await select(paths), fallback, pr)
}

type ImportSite = { test: string; line: number; specifier: string }

// 只核对根单测源码的静态值导入。别名和扩展名交给同一个 Vite 实例解析，不推断调用或执行覆盖。
async function directImports(
  vitest: Vitest,
  all: Set<string>,
  changed: Set<string>,
  planned: Set<string>,
  pr: Set<string> | null,
) {
  const imports: (ImportSite & { path: string })[] = []
  const unresolved: ImportSite[] = []
  const unparsed: string[] = []
  const resolver = vitest.vite.environments.ssr.pluginContainer
  const inspect = async (test: string) => {
    const source = await readFile(test, 'utf8')
    const parsed = parseSync(test, source)
    if (parsed.errors.length) {
      unparsed.push(test)
      return
    }
    const local = parsed.module.staticImports.filter(
      ({ entries, moduleRequest }) =>
        entries.some((entry) => !entry.isType) &&
        ['.', '#', '@/', '@verluma/'].some((prefix) => moduleRequest.value.startsWith(prefix)),
    )
    await Promise.all(
      local.map(async ({ start, moduleRequest: { value: specifier } }) => {
        const resolved = await resolver.resolveId(specifier, resolve(test)).catch(() => null)
        // 别名即使没有对应文件，Vite 也可能返回替换前缀后的路径。
        const path = resolved && existsSync(resolved.id) ? projectPath(resolved.id) : null
        if (path && !changed.has(path)) {
          return
        }
        const site = { test, line: source.slice(0, start).split('\n').length, specifier }
        if (path) {
          imports.push({ ...site, path })
        } else {
          unresolved.push(site)
        }
      }),
    )
  }
  await Promise.all([...all].map(inspect))
  const bySite = (a: ImportSite, b: ImportSite) =>
    byPath(a.test, b.test) || a.line - b.line || byPath(a.specifier, b.specifier)
  const tests = new Set(imports.map(({ test }) => test))
  return {
    imports: imports.sort(bySite),
    outsidePlan: [...tests.difference(planned)].sort(byPath),
    prPlanned: pr?.size ?? null,
    outsidePrPlan: pr ? [...tests.difference(pr)].sort(byPath) : null,
    unparsed: unparsed.sort(byPath),
    unresolved: unresolved.sort(bySite),
  }
}

export async function compareTests(
  changes: { path: string; status: string }[],
  steps: string[][],
  localChanges = changes,
) {
  const step = steps.find(([cmd]) => cmd === 'test' || cmd === 'test:scope')
  if (!step) {
    return null
  }
  const paths = changes.map(({ path }) => resolve(path))
  const vitest = await createVitest('test', { watch: false, run: true })
  try {
    const all = files(await vitest.globTestSpecifications())
    const scopes = new URL('../template/test-scopes.mjs', import.meta.url)
    const selector = existsSync(scopes) ? await import(scopes.href) : null
    // PR 使用原始差异。本地会合并随源码更新的生成物，且可能显式补选测试。
    const pr = selector ? new Set<string>(selector.testsForChanges([...all], changes).files) : null
    let planned: Set<string>
    if (step[0] === 'test:scope') {
      if (!selector) {
        throw new Error('无法对照 test:scope，当前工程缺少模块选测工具')
      }
      const includes = step.filter((_, i) => step[i - 1] === '--include')
      planned = new Set(selector.testsForChanges([...all], localChanges, includes).files)
    } else {
      planned = files(await vitest.globTestSpecifications(step.slice(1)))
    }
    const fromSource = await relatedTo(vitest, planned, paths, pr)
    // 依赖缓存是否启用在 Vitest 实例创建时确定，不能在已有实例上临时切换。
    const recorded = await createVitest('test', {
      watch: false,
      run: true,
      experimental: { recordDependencies: true },
    })
    try {
      return {
        discovered: all.size,
        planned: planned.size,
        direct: await directImports(vitest, all, new Set(changes.map((c) => c.path)), planned, pr),
        static: fromSource,
        recorded: await relatedTo(recorded, planned, paths, pr),
      }
    } finally {
      await recorded.close()
    }
  } finally {
    await vitest.close()
  }
}
