import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const pnpm = (...args: string[]) => execFileSync('pnpm', args, { encoding: 'utf8' }).trim()

function installed(path: string) {
  const { name, version } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'))
  return { name: String(name), version: String(version) }
}

interface LockedPackage {
  from?: string
  version?: string
  resolved?: string
  dependencies?: Record<string, LockedPackage>
  devDependencies?: Record<string, LockedPackage>
  optionalDependencies?: Record<string, LockedPackage>
}

// 只报告精确版本及源主机，不打印带认证信息的 URL、工作区路径或配置全集。
export function trustReport(exclusions: string[], tree: LockedPackage[]) {
  const found = new Map<string, Set<string>>()
  function visit(pkg: LockedPackage) {
    if (pkg.from && pkg.version) {
      const key = pkg.from + '@' + pkg.version
      const url = pkg.resolved && URL.parse(pkg.resolved)
      const source = url && url.protocol === 'https:' ? url.host : 'unknown'
      found.getOrInsertComputed(key, () => new Set()).add(source)
    }
    for (const children of [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies]) {
      Object.values(children ?? {}).forEach(visit)
    }
  }
  tree.forEach(visit)
  return exclusions.map((spec) => {
    const hosts = found.get(spec)
    return { spec, locked: !!hosts, hosts: [...(hosts ?? [])].sort() }
  })
}

export function toolchain() {
  const exclusions: string[] =
    JSON.parse(pnpm('config', 'get', 'trustPolicyExclude', '--json')) ?? []
  const names = exclusions.map((entry) => {
    const match = /^((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*)@\d+\.\d+\.\d+(?:-[\w.-]+)?$/.exec(
      entry,
    )
    if (!match) {
      throw new Error('检测到无法按精确版本核对的信任例外，请检查 pnpm-workspace.yaml')
    }
    return match[1]!
  })
  const tree = names.length
    ? JSON.parse(pnpm('list', '--lockfile-only', '--json', '-r', '--depth', 'Infinity', ...names))
    : []
  return {
    node: process.version,
    pnpm: pnpm('--version'),
    lockSha256: createHash('sha256').update(readFileSync('pnpm-lock.yaml')).digest('hex'),
    tools: {
      typescript: installed('node_modules/typescript'),
      effect: installed('node_modules/effect'),
      vite: installed('apps/admin/node_modules/vite'),
      vitePlus: installed('node_modules/vite-plus'),
      vitest: installed('node_modules/vitest'),
      registry: installed('libs/registry-plugin'),
      routes: installed('apps/admin/node_modules/@tanstack/router-plugin'),
      messages: installed('apps/admin/node_modules/@inlang/paraglide-js'),
      drizzleKit: installed('libs/db/node_modules/drizzle-kit'),
    },
    trustPolicy: JSON.parse(pnpm('config', 'get', 'trustPolicy', '--json')),
    exceptions: trustReport(exclusions, tree),
  }
}
