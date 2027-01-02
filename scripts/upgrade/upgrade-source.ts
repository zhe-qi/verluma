import type { Change, FileRule } from './upgrade-catalog.ts'
import { fromCommit } from './verluma.ts'

// 派生工程可能没有发布工具和注册表依赖。按上游包名匹配，任一消费方在锁中即可保留。
export const optionalPackages: Record<string, Record<string, string[]>> = {
  'apps/admin/package.json': {
    '@better-auth/oauth-provider': ['external'],
    ai: ['ai'],
    '@ai-sdk/react': ['ai'],
    '@shadcn/react': ['ai'],
    streamdown: ['ai'],
    '@xyflow/react': ['approvals'],
  },
  'apps/api/package.json': {
    'csv-parse': ['context-engine'],
    ai: ['ai'],
    '@ai-sdk/openai-compatible': ['ai'],
    '@better-auth/mcp': ['external'],
    '@better-auth/oauth-provider': ['external'],
    '@verluma/typst': ['printing'],
    '@verluma/csv': ['csv'],
    '@verluma/excelize': ['excelize'],
    fflate: ['exports', 'imports', 'excelize'],
    saxes: ['enterprise-identity', 'context-engine'],
  },
}

export function hasModules(rule: FileRule, modules: ReadonlySet<string>) {
  return (
    rule.modules.every((id) => modules.has(id)) &&
    (!rule.anyOf || rule.anyOf.some((id) => modules.has(id)))
  )
}

// 只比较历史清单中适用于本工程的字段。业务改名和单引擎脚本仍以本地内容为准。
function manifest(path: string, data: Buffer, modules: ReadonlySet<string>) {
  const pkg = JSON.parse(data.toString('utf8'))
  const scripts = pkg.scripts ?? {}
  switch (path) {
    case 'package.json':
      for (const name of ['template', 'template:check', 'test:scope', 'test:tools']) {
        delete scripts[name]
      }
      if (scripts['check:ci']) {
        scripts['check:ci'] = scripts['check:ci']
          .split(' && ')
          .filter((step: string) => !/^pnpm (?:run )?(?:template:check|test:tools)$/.test(step))
          .join(' && ')
      }
      if (!modules.has('ai')) {
        delete scripts['ai:eval']
      }
      if (!modules.has('printing')) {
        delete scripts['build:printing']
        delete scripts['test:printing']
      }
      if (!modules.has('excelize') || !modules.has('csv')) {
        delete scripts['build:transfers']
        delete scripts['test:transfers']
      }
      break
    case 'libs/csv/package.json':
      delete scripts.bench
      delete scripts['bench:history']
      delete scripts['load:history']
      break
    case 'libs/db/package.json':
      if (!modules.has('context-engine')) {
        delete scripts['db:context:bind']
        delete scripts['db:context:vectors']
      }
      break
    case 'apps/api/package.json':
    case 'apps/admin/package.json':
      if (path === 'apps/api/package.json' && !modules.has('ai')) {
        delete pkg.imports?.['#ai-capabilities']
      }
      if (path === 'apps/api/package.json' && !modules.has('printing')) {
        delete scripts['printing:examples']
        if (scripts.build) {
          scripts.build = scripts.build.replace(' && node dist/printing-check.js', '')
        }
      }
      for (const [name, consumers] of Object.entries(optionalPackages[path]!)) {
        if (!consumers.some((id) => modules.has(id))) {
          delete pkg.dependencies?.[name]
          delete pkg.devDependencies?.[name]
        }
      }
      break
    case 'apps/api/config/runtime.example.json':
      if (!modules.has('exports')) {
        delete pkg.transfers
      }
      break
    case 'apps/admin/messages/en.json':
    case 'apps/admin/messages/zh-CN.json':
      for (const key of Object.keys(pkg)) {
        if (
          (!modules.has('context-engine') && key.startsWith('context_engine_')) ||
          (!modules.has('printing') && key.startsWith('printing_')) ||
          (!modules.has('enterprise-identity') &&
            (key === 'nav_enterprise_identity' || key.startsWith('enterprise_identity_'))) ||
          (!modules.has('external') && key.startsWith('oauth_'))
        ) {
          delete pkg[key]
        }
      }
      break
    default:
      return data
  }
  return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
}

function workspace(text: string, modules: ReadonlySet<string>) {
  const dependencies = Object.values(optionalPackages)
  let inCatalog = false
  return text
    .split('\n')
    .filter((line) => {
      if (/^[^\s#]/.test(line)) {
        inCatalog = line.trim() === 'catalog:'
      }
      const name = inCatalog && /^  ['"]?([^'": ]+)['"]?: /.exec(line)?.[1]
      if (!name) {
        return true
      }
      const consumers = dependencies.flatMap((packages) =>
        Object.hasOwn(packages, name) ? packages[name]! : [],
      )
      return !consumers.length || consumers.some((id) => modules.has(id))
    })
    .join('\n')
}

// 逐行识别独占一行的历史标记，避免误处理正文里的示例。标记不配对时拒绝生成补丁。
function conditionalText(path: string, text: string, modules: ReadonlySet<string>) {
  const lines = []
  const stack: { end: string; keep: boolean }[] = []
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    const marker =
      /^(?:#|\/\/|--|<!--) (module:[\w-]+|endmodule|template:start|template:end)(?: -->)?$/.exec(
        line.trim(),
      )?.[1]
    if (!marker) {
      if (stack.every(({ keep }) => keep)) {
        lines.push(line)
      }
      continue
    }
    if (marker === 'endmodule' || marker === 'template:end') {
      if (stack.pop()?.end !== marker) {
        throw new Error(`上游修复的条件标记不配对：${path}`)
      }
    } else if (marker === 'template:start') {
      stack.push({ end: 'template:end', keep: false })
    } else {
      const id = marker.slice('module:'.length)
      // 公告已是常驻模块，旧文档仍有 notices 标记。
      stack.push({
        end: 'endmodule',
        keep: id === 'notices' || (id !== 'template' && modules.has(id)),
      })
    }
  }
  if (stack.length) {
    throw new Error(`上游修复的条件标记不配对：${path}`)
  }
  if (path.endsWith('.md') || path === 'llms.txt') {
    return (
      lines
        .filter(
          (line) =>
            !/pnpm (?:run )?test:(?:scope|tools)\b/.test(line) &&
            (modules.has('ai') ||
              (!line.includes('extend-ai-capability') &&
                !/^- \*\*AI (?:助手|assistant)/.test(line))),
        )
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trimEnd() + '\n'
    )
  }
  return lines.join('\n')
}

/** 仅从已校验修复提交读取一项差异，两端独立判断归属，生成物由派生工程重建。 */
export function fixSources(
  repo: string,
  sha: string,
  change: Change,
  modules: ReadonlySet<string>,
) {
  const { path, before, after } = change
  function read(ref: string, rule: FileRule | null) {
    if (rule?.kind !== 'source' || !hasModules(rule, modules)) {
      return undefined
    }
    const version = fromCommit(repo, ref, path)
    if (!version) {
      throw new Error(`发布清单所列文件不存在：${ref}:${path}`)
    }
    const { data } = version
    if (version.mode === '120000' || data.includes(0)) {
      return version
    }
    if (
      path === 'package.json' ||
      path.endsWith('/package.json') ||
      path === 'apps/api/config/runtime.example.json' ||
      path.startsWith('apps/admin/messages/')
    ) {
      return { ...version, data: manifest(path, data, modules) }
    }
    const workspaceFile = path === 'pnpm-workspace.yaml'
    if (
      !workspaceFile &&
      !data.includes('module:') &&
      !data.includes('template:start') &&
      !data.includes('template:end') &&
      !data.includes('endmodule') &&
      !data.includes('extend-ai-capability')
    ) {
      return version
    }
    const text = conditionalText(path, data.toString('utf8'), modules)
    return { ...version, data: Buffer.from(workspaceFile ? workspace(text, modules) : text) }
  }
  return { base: read(sha + '^', before), upstream: read(sha, after) }
}
