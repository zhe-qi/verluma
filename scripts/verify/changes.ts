import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import process from 'node:process'

export type Change = { path: string; status: 'A' | 'M' | 'D' }

function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
}

function hasHead() {
  return spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' }).status === 0
}

function untracked() {
  return git('ls-files', '--others', '--exclude-standard', '-z')
}

// 当前 TanStack 生成器使用 8 位会话 ID 和 32 位路径哈希。只排除该目录直属的已知文件名。
const temporary =
  /^apps\/admin\/\.tanstack\/tmp\/(?:[a-f0-9]{8}-[a-f0-9]{32}|[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12})$/

export function changesSince(base: string): Change[] {
  const unborn = base === 'HEAD' && !hasHead()
  const paths = new Set(
    unborn
      ? git('ls-files', '--cached', '-z')
      : git('diff', '--name-only', '--no-renames', '-z', '--end-of-options', base, '--'),
  )
  const previous = new Set(
    unborn ? [] : git('ls-tree', '-r', '--name-only', '-z', '--end-of-options', base),
  )
  for (const path of untracked()) {
    if (
      !temporary.test(path) ||
      previous.has(path) ||
      !lstatSync(path, { throwIfNoEntry: false })?.isFile()
    ) {
      paths.add(path)
    }
  }
  return [...paths]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((path) => ({ path, status: !existsSync(path) ? 'D' : previous.has(path) ? 'M' : 'A' }))
}

function inside(path: string) {
  return path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

function projectPath(file: string) {
  const path = relative(process.cwd(), resolve(file))
  if (!inside(path) || path.startsWith('-') || path.includes('\0')) {
    throw new Error('无效项目文件：' + file)
  }
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (!inside(relative(process.cwd(), realpathSync(path))) || !statSync(path).isFile()) {
      throw new Error('无效项目文件：' + file)
    }
  }
  return path.split(sep).join('/')
}

export function explicitChanges(files: string[]): Change[] {
  const selected = new Map<string, Change['status']>(files.map((file) => [projectPath(file), 'M']))
  const deleted = new Map<string, string>()
  const added = new Set<string>()
  function pair(from: string, to: string) {
    if (selected.has(from) || selected.has(to)) {
      selected.set(projectPath(from), 'D')
      selected.set(projectPath(to), 'A')
    }
  }

  // Git 识别暂存的重命名。只读取新增、删除及重命名，保留空格和换行。
  const diff = hasHead()
    ? git(
        'diff',
        '--relative',
        '--raw',
        '--no-abbrev',
        '-z',
        '-M',
        '--diff-filter=ADR',
        'HEAD',
        '--',
      )
    : []
  let i = 0
  function next() {
    const value = diff[i++]
    if (!value) {
      throw new Error('无法解析 Git 差异')
    }
    return value
  }
  while (i < diff.length) {
    const [, , hash, , status] = next().split(' ')
    if (!hash || !status) {
      throw new Error('无法解析 Git 差异')
    }
    const path = next()
    if (status.startsWith('R')) {
      const to = next()
      if (!existsSync(path)) {
        pair(path, to)
      }
    } else if (status === 'A') {
      added.add(path)
    } else if (!existsSync(path)) {
      deleted.set(path, hash)
    }
  }
  for (const path of selected.keys()) {
    if (deleted.has(path)) {
      selected.set(path, 'D')
    } else if (!existsSync(path) && selected.get(path) !== 'D') {
      throw new Error('无效项目文件：' + path)
    }
  }

  // 未暂存目标不在 git diff 中。只有两侧内容唯一匹配才补齐，绝不写入索引。
  if (deleted.size) {
    const others = untracked().filter((path) =>
      lstatSync(path, { throwIfNoEntry: false })?.isFile(),
    )
    const relevant = (path: string) => selected.has(path)
    if ([...deleted.keys(), ...added, ...others].some(relevant)) {
      const hashes: string[] = []
      for (let offset = 0; offset < others.length; offset += 128) {
        const batch = others.slice(offset, offset + 128)
        hashes.push(
          ...git('hash-object', '--no-filters', '--', ...batch)
            .join('')
            .trim()
            .split('\n'),
        )
      }
      const sources = Map.groupBy(deleted.keys(), (path) => deleted.get(path))
      const targets = Map.groupBy(others, (_, i) => hashes[i])
      for (const [hash, from] of sources) {
        const to = targets.get(hash)
        if (hash && from.length === 1 && from[0] && to?.length === 1 && to[0]) {
          pair(from[0], to[0])
          deleted.delete(from[0])
          targets.delete(hash)
        }
      }
      const remaining = [...added, ...[...targets.values()].flat()]
      if (deleted.size && remaining.length && [...deleted.keys(), ...remaining].some(relevant)) {
        console.warn(
          '无法判明是否重命名，请用 pnpm verify --changed --plan 复核完整差异，并显式列出两端。',
        )
      }
    }
  }
  return [...selected].map(([path, status]) => ({ path, status }))
}
