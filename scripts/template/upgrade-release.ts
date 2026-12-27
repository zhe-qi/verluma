import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import {
  type Change,
  type FileRule,
  type Release,
  changedPaths,
  releaseCatalog,
  releaseDirectory,
  safePath,
  validateDependencies,
  validateRelease,
} from '../upgrade/upgrade-catalog.ts'
import { git, revision } from '../upgrade/verluma.ts'

const version = process.argv.at(2)
const mode = process.argv.at(3)
if (
  !version ||
  !/^v?\d+\.\d+\.\d+$/.test(version) ||
  (mode !== undefined && mode !== '--write') ||
  process.argv.length > 4
) {
  throw new Error('用法：node scripts/template/upgrade-release.ts <版本标签> [--write]')
}
const repo = resolve(import.meta.dirname, '../..')
const manifest = join(repo, releaseDirectory, `${version}.json`)
const original = readFileSync(manifest, 'utf8')
const release: Release = JSON.parse(original)
const target = revision(repo, 'HEAD', 'commit')
const dir = mkdtempSync(join(tmpdir(), 'verluma-release-'))
const worktree = join(dir, 'history')
try {
  // 历史两端用各自提交的模板规则与工作区依赖求值。
  git(repo, ['clone', '-q', '--shared', '--no-checkout', '--', repo, worktree])
  const requests = new Map<string, Set<string>>()
  for (const fix of release.fixes) {
    for (const entry of fix.commits) {
      const paths = changedPaths(repo, entry.sha)
      if (!paths.every(safePath)) {
        throw new Error(`无效的交付路径：${entry.sha}`)
      }
      for (const ref of [entry.sha + '^', entry.sha]) {
        const sha = revision(repo, ref, 'commit')
        const set = requests.get(sha) ?? new Set()
        for (const path of paths) {
          set.add(path)
        }
        requests.set(sha, set)
      }
    }
  }

  const results = new Map<string, Map<string, FileRule | null>>()
  let installedLock: string | undefined
  for (const [ref, paths] of requests) {
    git(worktree, ['checkout', '--detach', '--quiet', ref])
    const dependencyLock = git(worktree, ['rev-parse', ref + ':pnpm-lock.yaml']).output.toString()
    if (dependencyLock !== installedLock) {
      execFileSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
        cwd: worktree,
        env: { ...process.env, CI: 'true' },
        stdio: 'inherit',
      })
      installedLock = dependencyLock
    }
    const script = `
      import { lstatSync, readFileSync } from 'node:fs'
      import { describeTemplateFile } from './scripts/template/delivery.ts'
      const paths = JSON.parse(readFileSync(0, 'utf8'))
      process.stdout.write(JSON.stringify(paths.map((path) => [
        path, lstatSync(path, { throwIfNoEntry: false })?.isFile() ? describeTemplateFile(path) : null,
      ])))
    `
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: worktree,
      encoding: 'utf8',
      input: JSON.stringify([...paths]),
    })
    results.set(ref, new Map(JSON.parse(output)))
  }
  for (const fix of release.fixes) {
    for (const entry of fix.commits) {
      const before = results.get(revision(repo, entry.sha + '^', 'commit'))!
      const after = results.get(entry.sha)!
      entry.files = changedPaths(repo, entry.sha).map((path): Change => ({
        path,
        before: before.get(path) ?? null,
        after: after.get(path) ?? null,
      }))
    }
  }
  validateRelease(repo, release, version, target)
  const historical = [...releaseCatalog(repo).fixes.values()].filter(
    (fix) => fix.version !== version,
  )
  validateDependencies([
    ...historical,
    ...release.fixes.map((fix) => ({ ...fix, version, releaseCommit: target })),
  ])
  const compiled = JSON.stringify(release, null, 2) + '\n'
  if (mode === '--write') {
    writeFileSync(manifest, compiled)
  } else if (JSON.stringify(JSON.parse(original)) !== JSON.stringify(release)) {
    throw new Error('交付元数据已过期，请使用 --write 重新生成再检查')
  }
  console.log(`已验证 ${version} 的 ${release.fixes.length} 条修复及其各版本交付规则`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
