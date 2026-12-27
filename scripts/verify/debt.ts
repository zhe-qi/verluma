import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { parseSync } from 'vite-plus'

type Site = { path: string; line: number; directive: string; rule?: string; hasReason: boolean }
type Entry = { site: Site; target: string; reason: string }

// 仅读取选中的路径。一次取回所有基线内容，按字节长度切分，兼容中文、空格和换行文件名。
function baseline(paths: string[], base: string) {
  // 常规路径兼容尚不支持 -Z 的 Git。
  const nul = paths.some((path) => path.includes('\n'))
  const separator = nul ? '\0' : '\n'
  const { status, stdout } = spawnSync('git', ['cat-file', '--batch', ...(nul ? ['-Z'] : [])], {
    input: paths.map((path) => base + ':./' + path + separator).join(''),
    maxBuffer: 64 * 1024 * 1024,
  })
  if (status !== 0) {
    return null
  }
  const files = new Map<string, string>()
  let start = 0
  for (const path of paths) {
    const end = stdout.indexOf(separator, start)
    const header = stdout.toString('utf8', start, end)
    start = end + 1
    if (header.endsWith(' missing')) {
      continue
    }
    const size = Number(header.split(' ')[2])
    if (!Number.isSafeInteger(size) || stdout[start + size] !== separator.charCodeAt(0)) {
      return null
    }
    files.set(path, stdout.toString('utf8', start, start + size))
    start += size + 1
  }
  return files
}

function exemptions(path: string, source: string) {
  const entries: Entry[] = []
  if (!/@ts-|lint-disable|(?:oxfmt|prettier)-ignore/.test(source)) {
    return entries
  }
  const parsed = parseSync(path, source)
  if (parsed.errors.length) {
    return null
  }
  const lines = source.split('\n')
  for (const comment of parsed.comments) {
    const text = comment.value.trim().replace(/^\/\s*(?=@ts-)/, '')
    const directive =
      /^@ts-(?:ignore|nocheck|expect-error)(?=\s|[：:]|$)/.exec(text)?.[0] ??
      /^(?:oxlint|eslint)-disable(?:-next-line|-line)?(?=\s|$)/.exec(text)?.[0] ??
      /^(?:oxfmt|prettier)-ignore(?:-start)?(?=\s|$)/.exec(text)?.[0]
    if (!directive) {
      continue
    }
    const rest = text.slice(directive.length).trim()
    const line = source.slice(0, comment.start).split('\n').length
    const target = directive.endsWith('-disable-line')
      ? source.slice(source.lastIndexOf('\n', comment.start) + 1, comment.start).trim()
      : (lines[line]?.trim() ?? '')
    const [rules, reason = ''] = directive.includes('lint-disable')
      ? rest.split(/(?:^|\s)--+/, 2)
      : [undefined, rest]
    const hasReason = /[\p{L}\p{N}]/u.test(reason)
    // 多规则注释按规则独立计数，调整顺序不影响结果。报告不回显原因和代码。
    const names =
      rules === undefined ? [undefined] : (rules.trim() || '*').split(/[,\s]+/).filter(Boolean)
    for (const rule of new Set(names)) {
      entries.push({
        site: { path, line, directive, rule, hasReason },
        target,
        reason: reason.trim(),
      })
    }
  }
  return entries
}

// 显式路径不含删除项。仅为有豁免的新路径查找同名、唯一的已删除文件，不报告范围外的移除。
function movedFiles(paths: Set<string>, base: string) {
  if (!paths.size) {
    return new Map<string, string>()
  }
  const diff = spawnSync(
    'git',
    [
      'diff',
      '--name-only',
      '--diff-filter=D',
      '--no-renames',
      '-z',
      '--end-of-options',
      base,
      '--',
    ],
    { encoding: 'utf8' },
  )
  if (diff.status !== 0) {
    return new Map<string, string>()
  }
  const names = Map.groupBy(paths, (path) => basename(path))
  const deleted = Map.groupBy(diff.stdout.split('\0').filter(Boolean), (path) => basename(path))
  const pairs = new Map<string, string>()
  for (const [name, current] of names) {
    const prior = deleted.get(name)
    if (current.length === 1 && prior?.length === 1) {
      pairs.set(prior[0]!, current[0]!)
    }
  }
  const sources = pairs.size && baseline([...pairs.keys()], base)
  return new Map(sources ? Array.from(sources, ([path, source]) => [pairs.get(path)!, source]) : [])
}

export function compareDebt(changes: { path: string; status: string }[], base = 'HEAD') {
  const selected = new Map(
    changes
      .filter(({ path }) => /\.[cm]?[jt]sx?$/.test(path))
      .map(({ path, status }) => [path, status]),
  )
  if (!selected.size) {
    return null
  }
  const files = baseline([...selected.keys()], base)
  const report = {
    base: files ? base : null,
    existing: 0,
    existingWithoutReason: 0,
    added: [] as Site[],
    negativeTests: [] as Site[],
    removed: [] as Site[],
    reasonLost: [] as Site[],
    reasonAdded: [] as Site[],
    skipped: [] as { path: string; reason: string }[],
  }
  if (!files) {
    return report
  }
  const before = new Set<Entry>()
  const after = new Set<Entry>()
  const newPaths = new Set<string>()
  for (const [path, status] of selected) {
    try {
      if (status !== 'D' && !lstatSync(path).isFile()) {
        report.skipped.push({ path, reason: '非普通文件' })
        continue
      }
      const previous = exemptions(path, files.get(path) ?? '')
      const current = status === 'D' ? [] : exemptions(path, readFileSync(path, 'utf8'))
      if (!previous || !current) {
        report.skipped.push({ path, reason: '源码解析失败' })
        continue
      }
      previous.forEach((entry) => before.add(entry))
      current.forEach((entry) => after.add(entry))
      if (current.length && status === 'M' && !files.has(path)) {
        newPaths.add(path)
      }
    } catch {
      report.skipped.push({ path, reason: '无法读取或解析源码' })
    }
  }
  const movedEntries = new Set<Entry>()
  for (const [path, source] of movedFiles(newPaths, base)) {
    for (const entry of exemptions(path, source) ?? []) {
      if (entry.target) {
        movedEntries.add(entry)
        before.add(entry)
      }
    }
  }
  // 先保留目标和说明均未变的重复项，再对照说明变化，最后按同文件同规则计数。行号只用于定位。
  for (const match of ['exact', 'target', 'rule']) {
    if (match === 'rule') {
      movedEntries.forEach((entry) => before.delete(entry))
    }
    const key = ({ site, target, reason }: Entry) => {
      // --changed 将移动拆成删除和新增。只有同名文件且目标代码相同才跨目录匹配。
      const moved = match !== 'rule' && target && selected.get(site.path) !== 'M'
      return JSON.stringify([
        moved ? [basename(site.path)] : site.path,
        site.directive,
        site.rule,
        match !== 'rule' && target,
        match === 'exact' && reason,
      ])
    }
    const groups = Map.groupBy(before, key)
    for (const entry of after) {
      const previous = groups.get(key(entry))?.shift()
      if (!previous) {
        continue
      }
      before.delete(previous)
      after.delete(entry)
      const { site } = entry
      if (previous.site.hasReason === site.hasReason) {
        report.existing++
        if (!site.hasReason) {
          report.existingWithoutReason++
        }
      } else if (site.hasReason) {
        report.reasonAdded.push(site)
      } else {
        report.reasonLost.push(site)
      }
    }
  }
  for (const { site } of after) {
    if (
      site.directive === '@ts-expect-error' &&
      site.hasReason &&
      /\.(?:test|spec|test-d)\.[cm]?tsx?$/.test(site.path)
    ) {
      report.negativeTests.push(site)
    } else {
      report.added.push(site)
    }
  }
  report.removed = Array.from(before, ({ site }) => site)
  return report
}

export function describeDebt(report: ReturnType<typeof compareDebt>) {
  if (!report) {
    return []
  }
  if (!report.base) {
    return ['无法读取 Git 基线，未比较规则豁免']
  }
  const { added, existing, removed, reasonLost, reasonAdded, negativeTests, skipped } = report
  if (
    !existing &&
    [added, removed, reasonLost, reasonAdded, negativeTests, skipped].every(
      (group) => !group.length,
    )
  ) {
    return []
  }
  const missing = added.filter((site) => !site.hasReason).length
  const lines = [
    `规则豁免（对比 ${report.base}）新增 ${added.length}（无理由 ${missing}），存量 ${existing}（无理由 ${report.existingWithoutReason}），` +
      `负向类型测试 ${negativeTests.length}，移除 ${removed.length}，补充原因 ${reasonAdded.length}，丢失原因 ${reasonLost.length}`,
  ]
  for (const site of [...reasonLost, ...added]) {
    const { path, line, directive, rule, hasReason } = site
    const action = directive.startsWith('@ts-')
      ? '优先修复类型，负向测试请用附说明的 @ts-expect-error'
      : '优先修复问题，确需豁免时缩小范围并用 -- 说明原因'
    const label = rule ? directive + ' ' + rule : directive
    lines.push(`${path}:${line} ${label}${hasReason ? '' : '（无理由）'} ${action}`)
  }
  for (const { path, reason } of skipped) {
    lines.push(`${path} 未比较豁免（${reason}）`)
  }
  return lines
}
