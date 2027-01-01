import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, normalize, sep } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

const usage =
  '用法：pnpm verluma diff <项目内文件> [--base <ref>] [--to <ref>] [--upstream <本地模板仓库>]'

export function git(cwd: string, args: string[], maxStatus = 0, input?: Buffer) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1' }
  // 每次 Git 操作以 cwd 为准，避免继承外部索引或对象库路径。
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_PREFIX',
    'GIT_NAMESPACE',
  ]) {
    delete env[key]
  }
  const result = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', ...args], {
    cwd,
    env,
    maxBuffer: 128 * 1024 * 1024,
    input,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status === null || result.status > maxStatus) {
    throw new Error(result.stderr.toString().trim() || `git ${args[0]} 失败`)
  }
  return { status: result.status, output: result.stdout }
}

export function revision(repo: string, ref: string, type: 'commit' | 'tree') {
  const result = git(
    repo,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{${type}}`],
    1,
  )
  if (result.status !== 0) {
    throw new Error(`模板仓库无法解析 ${type}：${ref}`)
  }
  return result.output.toString().trim()
}

export function releaseTags(repo: string, pointsAt?: string) {
  const tags = git(repo, ['tag', '--list', ...(pointsAt ? ['--points-at', pointsAt] : [])])
    .output.toString()
    .split('\n')
    .filter((tag) => /^v?\d+\.\d+\.\d+$/.test(tag))
  const versions = new Intl.Collator('en', { numeric: true })
  return tags.sort((a, b) => versions.compare(b.replace(/^v/, ''), a.replace(/^v/, '')))
}

export function templateBaseline(repo: string, modules: Iterable<string>) {
  const baselineCommit = revision(repo, 'HEAD', 'commit')
  return {
    baselineCommit,
    baselineTree: revision(repo, baselineCommit, 'tree'),
    baselineTag: releaseTags(repo, baselineCommit)[0] ?? null,
    sourceDirty:
      git(repo, ['status', '--porcelain=v1', '--untracked-files=normal']).output.length > 0,
    modules: [...modules].sort(),
  }
}

export function lockedBase(root: string, repo: string) {
  try {
    const lock: { baselineCommit?: unknown; baselineTree?: unknown } = JSON.parse(
      readFileSync(join(root, 'verluma.lock'), 'utf8'),
    )
    if (
      typeof lock.baselineCommit !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(lock.baselineCommit) ||
      revision(repo, lock.baselineCommit, 'commit') !== lock.baselineCommit ||
      revision(repo, lock.baselineCommit, 'tree') !== lock.baselineTree
    ) {
      throw new Error('基线 commit 与 tree 不匹配')
    }
    return lock.baselineCommit
  } catch (cause) {
    throw new Error(
      `无法验证 verluma.lock 的基线。请用 --upstream 指定模板仓库，或用 --base 指定可用基线。\n${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

export type FileVersion = { mode: string; data: Buffer } | undefined

export function fromCommit(repo: string, commit: string, path: string): FileVersion {
  const entry = git(repo, ['ls-tree', '-z', '--full-tree', commit, '--', path]).output.toString()
  if (!entry) {
    return undefined
  }
  const [mode, type, oid] = entry.slice(0, entry.indexOf('\t')).split(' ')
  if (type !== 'blob' || !mode || !oid || !entry.includes('\t')) {
    throw new Error(`只能比对单个文件：${path}`)
  }
  return { mode, data: git(repo, ['cat-file', 'blob', oid]).output }
}

// 只使用 Git 的换行元数据，不运行仓库配置的外部 clean filter。
export function normalizeWorktree(root: string, path: string, version: FileVersion): FileVersion {
  if (!version || version.mode === '120000' || !version.data.includes('\r\n')) {
    return version
  }
  const listing = git(root, ['ls-files', '--eol', '-z', '--cached', '--others', '--', path], 128)
  const [meta = ''] = listing.output.toString().split('\t', 1)
  const eol = meta.trim().match(/^i\/(\S*)\s+w\/(\S*)\s+attr\/(.*)$/)
  if (!eol || eol[3] === '-text') {
    return version
  }
  const [, index, working, attributes = ''] = eol
  const explicitText =
    attributes.startsWith('text ') || attributes === 'text' || attributes.startsWith('eol=')
  if (!explicitText) {
    if (working === '-text' || index === 'crlf' || index === 'mixed') {
      return version
    }
    if (!attributes.startsWith('text=auto')) {
      const setting = git(root, ['config', '--get', 'core.autocrlf'], 1).output.toString().trim()
      if (!['true', 'input'].includes(setting.toLowerCase())) {
        return version
      }
    }
  }
  return {
    ...version,
    data: Buffer.from(version.data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1'),
  }
}

export function fromWorktree(root: string, path: string): FileVersion {
  let parent = root
  for (const part of path.split(sep).slice(0, -1)) {
    parent = join(parent, part)
    const stat = lstatSync(parent, { throwIfNoEntry: false })
    if (!stat) {
      return undefined
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝穿过目录链接：${parent}`)
    }
    if (!stat.isDirectory()) {
      return undefined
    }
  }
  const file = join(root, path)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) {
    return undefined
  }
  if (stat.isSymbolicLink()) {
    return { mode: '120000', data: readlinkSync(file, { encoding: 'buffer' }) }
  }
  if (!stat.isFile()) {
    throw new Error(`只能比对单个文件：${path}`)
  }
  return {
    mode: stat.mode & 0o100 ? '100755' : '100644',
    data: readFileSync(file),
  }
}

export function same(a: FileVersion, b: FileVersion) {
  if (!a || !b) {
    return a === b
  }
  return a.mode === b.mode && a.data.equals(b.data)
}

function showChanges(base: FileVersion, local: FileVersion, upstream: FileVersion) {
  const changedLocal = !same(local, base)
  const changedUpstream = !same(upstream, base)
  if (!changedLocal && !changedUpstream) {
    console.log('无改动')
    return
  }

  if (changedLocal && changedUpstream) {
    console.log(same(local, upstream) ? '双方都改（结果相同）' : '双方都改（需人工合并）')
  } else {
    console.log(changedLocal ? '仅本地改' : '仅上游改')
  }
  // 模式与缺失单独展示，以区分空文件、新增、删除、链接和可执行位。
  console.log(
    `base ${base?.mode ?? '缺失'} | local ${local?.mode ?? '缺失'} | upstream ${upstream?.mode ?? '缺失'}`,
  )
  const dir = mkdtempSync(join(tmpdir(), 'verluma-diff-'))
  try {
    for (const [name, version] of Object.entries({ base, local, upstream })) {
      writeFileSync(join(dir, name), version?.data ?? '')
    }
    const patch = (name: string) => {
      const options = ['--no-index', '--no-ext-diff', '--no-textconv', '--no-color']
      process.stdout.write(git(dir, ['diff', ...options, '--', 'base', name], 1).output)
    }

    if (
      changedLocal &&
      changedUpstream &&
      !same(local, upstream) &&
      ![base, local, upstream].some((v) => v?.data.includes(0))
    ) {
      const merge = git(
        dir,
        ['merge-file', '-p', '--diff3', '--', 'local', 'base', 'upstream'],
        127,
      )
      if (merge.status > 0) {
        writeFileSync(join(dir, 'conflict'), merge.output)
        patch('conflict')
        return
      }
    }
    if (changedLocal) {
      patch('local')
    }
    if (changedUpstream && !same(local, upstream)) {
      patch('upstream')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function diff() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { base: { type: 'string' }, to: { type: 'string' }, upstream: { type: 'string' } },
  })
  const [command, file] = positionals
  if (positionals.length !== 2 || command !== 'diff' || !file) {
    throw new Error(usage)
  }
  const path = normalize(file)
  if (
    isAbsolute(path) ||
    path === '.' ||
    path.endsWith(sep) ||
    path.split(sep).some((part) => ['..', '.git'].includes(part))
  ) {
    throw new Error(usage)
  }
  const root = process.cwd()
  const repo = values.upstream ?? process.env.VERLUMA_UPSTREAM ?? root
  const base =
    values.base === undefined ? lockedBase(root, repo) : revision(repo, values.base, 'commit')
  const tag = values.to === undefined ? releaseTags(repo)[0] : undefined
  const target = values.to ?? (tag && `refs/tags/${tag}`)
  if (!target) {
    throw new Error('模板仓库没有 release tag，请用 --to 指定目标 ref。')
  }
  const to = revision(repo, target, 'commit')
  const local = normalizeWorktree(root, path, fromWorktree(root, path))
  const before = fromCommit(repo, base, path)
  const after = fromCommit(repo, to, path)
  if (!before && !after && !local) {
    throw new Error(`三个版本都没有此文件：${path}`)
  }
  console.log(`${path}\nbase ${base}\nto   ${to} (${target})`)
  showChanges(before, local, after)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const run = async () => {
    if (args[0] === 'tables') {
      const { tableUpgrade } = await import('./tables.ts')
      tableUpgrade(args.slice(1))
    } else if (args[0] === 'updates' || args[0] === 'patch') {
      const { runUpgrade } = await import('./upgrade.ts')
      await runUpgrade(args)
    } else {
      diff()
    }
  }
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
