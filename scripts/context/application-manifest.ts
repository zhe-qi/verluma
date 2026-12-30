import process from 'node:process'

import { readApplicationIndex } from '@verluma/registry-plugin'

import { loadOperationCatalog, readSideEffectHints } from './operation-context.ts'
import { readTransitions, type Transitions } from './state-transitions.ts'

type Domain = Awaited<ReturnType<typeof readApplicationIndex>>['domains'][number]

// 导出事实和位置。谓词原文、异常正文、源码片段只留在显式的单项诊断中。
function transitionFacts(group: Transitions | undefined) {
  if (!group) {
    return null
  }
  if (group.status === 'partial') {
    return { ...group, reason: '请用 --transitions 核对状态表和写入条件。' }
  }
  return {
    ...group,
    writes: group.writes.map(({ repo, from, to, basis }) => ({ repo, from, to, basis })),
  }
}

export async function readApplicationManifest(extraTests: (domain: Domain) => string[]) {
  const { domains, driftedFiles, ...registry } = await readApplicationIndex(process.cwd())
  const [catalog, effects, transitions] = await Promise.all([
    loadOperationCatalog(driftedFiles).catch(() => null),
    readSideEffectHints(domains),
    Promise.all(domains.map((domain) => readTransitions(domain))),
  ])
  const issues: string[] = []
  if (driftedFiles.length) {
    issues.push('注册表存在漂移，请检查 pnpm gen:check。')
  }
  if (!catalog) {
    issues.push('无法确认当前工程契约，操作列表未知。')
  }
  const operations = catalog
    ? domains.flatMap((domain) =>
        catalog(domain).map(({ scope, name, facts }) => {
          const op = facts()
          if (
            !op.access ||
            [...op.schemaHints.input, ...op.schemaHints.output].some((s) => 'reason' in s)
          ) {
            issues.push(op.id + ' 的访问声明或 Schema 投影不完整。')
          }
          return {
            domain: domain.domain,
            scope,
            name,
            contractFile: domain.contract + '/' + scope + '.ts',
            routerFile: domain.backend + '/router.ts',
            ...op,
          }
        }),
      )
    : null
  const entries = domains.map((domain, i) => {
    const stateTransitions = transitionFacts(transitions[i])
    const source = effects.find((entry) => entry.file === domain.backend + '/service.ts')
    if (stateTransitions?.status === 'partial' || source?.hints === null) {
      issues.push(domain.domain + ' 的状态跃迁或服务线索解析不完整。')
    }
    return {
      ...domain,
      extraTests: extraTests(domain),
      stateTransitions,
      sideEffects: { status: 'unknown', source: source ?? null },
    }
  })
  return {
    schemaVersion: 1,
    status: issues.length ? 'partial' : 'resolved',
    issues,
    driftedFiles,
    ...registry,
    domains: entries,
    operations,
    limits: {
      hints: ['frontend', 'routes', 'tests', 'extraTests', 'schemaHints', 'sideEffects.source'],
      operations: '仅含已装配的 oRPC 契约，错误和审计为声明。独立 HTTP 插件见模块贡献。',
      sideEffects:
        '服务文件中的位置不代表操作调用链，实际副作用未知。用 --operation 核对单个操作。',
      unknown: 'null 表示未知或未接入，空数组仅代表在本次范围内没有命中。',
    },
  }
}
