import { randomUUID } from 'node:crypto'
import { relative, resolve } from 'node:path'
import process from 'node:process'

import { createVitest, type TestSpecification, type Vitest } from 'vitest/node'

const files = (specs: TestSpecification[]) =>
  new Set(specs.map((s) => relative(process.cwd(), s.moduleId).replaceAll('\\', '/')))

const byPath = (left: string, right: string) => left.localeCompare(right, 'en')

function compare(plan: Set<string>, related: Set<string>, fallback: Set<string>) {
  // 无依赖记录、上次失败等原因会使 Vitest 无条件选中测试，不能据此推断有依赖。
  const matches = related.difference(fallback)
  const comparable = plan.difference(fallback)
  return {
    unconditional: fallback.size,
    comparableInPlan: comparable.size,
    matches: matches.size,
    outsidePlan: [...matches.difference(plan)].sort(byPath),
    onlyInPlan: [...comparable.difference(matches)].sort(byPath),
  }
}

async function relatedTo(vitest: Vitest, planned: Set<string>, paths: string[]) {
  const select = async (input: string[]) => {
    vitest.config.related = input
    return files(await vitest.getRelevantTestSpecifications())
  }
  const fallback = await select([resolve('verluma-probe-' + randomUUID())])
  return compare(planned, await select(paths), fallback)
}

export async function compareTests(changes: { path: string; status: string }[], steps: string[][]) {
  const step = steps.find(([cmd]) => cmd === 'test' || cmd === 'test:scope')
  if (!step) {
    return null
  }
  const paths = changes.map(({ path }) => resolve(path))
  const vitest = await createVitest('test', { watch: false, run: true })
  try {
    const all = files(await vitest.globTestSpecifications())
    let planned: Set<string>
    if (step[0] === 'test:scope') {
      // 只有模板仓会计划 test:scope。派生工程不携带矩阵规划器。
      const { testsForChanges } = await import(
        new URL('../template/test-scopes.mjs', import.meta.url).href
      )
      const includes = step.filter((_, i) => step[i - 1] === '--include')
      planned = new Set(testsForChanges([...all], changes, includes).files)
    } else {
      planned = files(await vitest.globTestSpecifications(step.slice(1)))
    }
    const fromSource = await relatedTo(vitest, planned, paths)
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
        static: fromSource,
        recorded: await relatedTo(recorded, planned, paths),
      }
    } finally {
      await recorded.close()
    }
  } finally {
    await vitest.close()
  }
}
