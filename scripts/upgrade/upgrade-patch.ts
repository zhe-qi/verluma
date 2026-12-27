import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { projectTemplateFile } from '../dev/template-project.ts'
import type { FileRule, ReleasedFix } from './upgrade-catalog.ts'
import {
  type FileVersion,
  fromCommit,
  fromWorktree,
  git,
  normalizeWorktree,
  same,
} from './verluma.ts'

type Conflict = {
  path: string
  commit: string
  reason: string
  base: string | null
  local: string | null
  upstream: string | null
  sections: string | null
}

function hasModules(rule: FileRule | null, modules: ReadonlySet<string>) {
  return (
    !!rule &&
    rule.modules.every((id) => modules.has(id)) &&
    (!rule.anyOf || rule.anyOf.some((id) => modules.has(id)))
  )
}

export function fixFiles(fix: ReleasedFix, modules: ReadonlySet<string>) {
  const paths = new Set<string>()
  const generated = new Set<FileRule['kind']>()
  for (const { files } of fix.commits) {
    for (const { path, before, after } of files) {
      for (const rule of [before, after]) {
        if (!rule || !hasModules(rule, modules)) {
          continue
        }
        if (rule.kind === 'source') {
          paths.add(path)
        } else {
          generated.add(rule.kind)
        }
      }
    }
  }
  return { paths, generated }
}

function projected(
  repo: string,
  ref: string,
  path: string,
  rule: FileRule | null,
  modules: ReadonlySet<string>,
) {
  if (rule?.kind !== 'source' || !hasModules(rule, modules)) {
    return undefined
  }
  const version = fromCommit(repo, ref, path)
  if (!version) {
    throw new Error(`发布清单所列文件不存在：${ref}:${path}`)
  }
  return { ...version, data: projectTemplateFile(path, version.data, modules) }
}

function mergeVersions(
  dir: string,
  local: FileVersion,
  base: FileVersion,
  upstream: FileVersion,
): { version: FileVersion } | { reason: string; sections?: Buffer } {
  if (same(local, base)) {
    return { version: upstream }
  }
  if (same(base, upstream) || same(local, upstream)) {
    return { version: local }
  }
  if (!base || !local || !upstream) {
    return { reason: 'add_delete_overlap' }
  }
  if (
    [base, local, upstream].some((version) => version.mode === '120000' || version.data.includes(0))
  ) {
    return { reason: 'binary_or_symlink_overlap' }
  }
  for (const [name, version] of Object.entries({ base, local, upstream })) {
    writeFileSync(join(dir, name), version.data)
  }
  const { status, output } = git(
    dir,
    ['merge-file', '-p', '--diff3', '--', 'local', 'base', 'upstream'],
    127,
  )
  if (status > 0) {
    return { reason: 'overlapping_changes', sections: output }
  }
  return {
    version: { mode: local.mode === base.mode ? upstream.mode : local.mode, data: output },
  }
}

function writeConflict(
  dir: string,
  path: string,
  commit: string,
  base: FileVersion,
  local: FileVersion,
  upstream: FileVersion,
  reason: string,
  sections?: Buffer,
): Conflict {
  const evidence = mkdtempSync(join(dir, 'conflict-'))
  const side = (name: string, version: FileVersion) => {
    if (!version) {
      return null
    }
    const file = join(evidence, name)
    writeFileSync(file, version.data)
    return file
  }
  const result = {
    path,
    commit,
    reason,
    base: side('base', base),
    local: side('local', local),
    upstream: side('upstream', upstream),
    sections: sections?.length ? join(evidence, 'merge.txt') : null,
  }
  if (result.sections) {
    writeFileSync(result.sections, sections!)
  }
  return result
}

function writeTree(dir: string, versions: Map<string, FileVersion>) {
  git(dir, ['read-tree', '--empty'])
  const entries = []
  for (const [path, version] of versions) {
    if (!version) {
      continue
    }
    const oid = git(dir, ['hash-object', '-w', '--stdin'], 0, version.data).output.toString().trim()
    entries.push(`${version.mode} ${oid}\t${path}\0`)
  }
  git(dir, ['update-index', '-z', '--index-info'], 0, Buffer.from(entries.join('')))
  return git(dir, ['write-tree']).output.toString().trim()
}

const applyArgs = ['apply', '--whitespace=nowarn']

export function preparePatch(
  root: string,
  repo: string,
  baseline: string,
  fix: ReleasedFix,
  modules: ReadonlySet<string>,
  suppliedPatch: string | undefined,
  sourceDirty: boolean,
) {
  const dir = mkdtempSync(join(tmpdir(), 'verluma-patch-'))
  let keep = false
  try {
    const mergeDir = join(dir, 'merge')
    mkdirSync(mergeDir)
    const deltas = new Map<string, { base: FileVersion; target: FileVersion; sha: string }>()
    const conflicts: Conflict[] = []
    const conflictingPaths = new Set<string>()
    // 先按提交顺序合成修复自身的变化。这样已完成的多提交修复不会和其中间状态冲突。
    for (const { sha, files } of fix.commits) {
      if (
        !sourceDirty &&
        git(repo, ['merge-base', '--is-ancestor', sha, baseline], 1).status === 0
      ) {
        continue
      }
      for (const { path, before, after } of files) {
        if (conflictingPaths.has(path)) {
          continue
        }
        const base = projected(repo, sha + '^', path, before, modules)
        const upstream = projected(repo, sha, path, after, modules)
        if (same(base, upstream)) {
          continue
        }
        const earlier = deltas.get(path)
        const local = earlier ? earlier.target : base
        const merged = mergeVersions(mergeDir, local, base, upstream)
        if ('reason' in merged) {
          conflicts.push(
            writeConflict(
              dir,
              path,
              sha,
              base,
              local,
              upstream,
              'fix_commit_overlap',
              merged.sections,
            ),
          )
          conflictingPaths.add(path)
          continue
        }
        deltas.set(path, { base: earlier ? earlier.base : base, target: merged.version, sha })
      }
    }

    const before = new Map<string, FileVersion>()
    const after = new Map<string, FileVersion>()
    for (const [path, { base, target, sha }] of deltas) {
      if (conflictingPaths.has(path)) {
        continue
      }
      const raw = fromWorktree(root, path)
      const normalized = normalizeWorktree(root, path, raw)
      const crlf =
        raw &&
        normalized &&
        !same(raw, normalized) &&
        !raw.data.toString('latin1').replaceAll('\r\n', '').includes('\n')
      const local = crlf ? normalized : raw
      const merged = mergeVersions(mergeDir, local, base, target)
      if ('reason' in merged) {
        conflicts.push(
          writeConflict(dir, path, sha, base, local, target, merged.reason, merged.sections),
        )
        continue
      }
      const version =
        crlf && merged.version && merged.version.mode !== '120000'
          ? {
              ...merged.version,
              data: Buffer.from(
                merged.version.data.toString('latin1').replaceAll('\n', '\r\n'),
                'latin1',
              ),
            }
          : merged.version
      if (!same(raw, version)) {
        before.set(path, raw)
        after.set(path, version)
      }
    }
    if (conflicts.length) {
      keep = true
      return {
        status: 'conflict' as const,
        reason: 'manual_merge',
        conflicts,
        evidenceDirectory: dir,
      }
    }
    if (!before.size) {
      return { status: 'needs_verification' as const, reason: 'no_source_delta' }
    }

    const scratch = join(dir, 'patch-tree')
    mkdirSync(scratch)
    git(scratch, ['init', '-q', '--template='])
    const oldTree = writeTree(scratch, before)
    const newTree = writeTree(scratch, after)
    const patch = git(scratch, [
      'diff-tree',
      '-r',
      '-p',
      '--binary',
      '--full-index',
      '--no-renames',
      '--no-color',
      '--no-commit-id',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      oldTree,
      newTree,
    ]).output
    const patchPath = join(dir, 'fix.patch')
    writeFileSync(patchPath, patch)

    try {
      git(root, [...applyArgs, '--check', '-'], 0, patch)
    } catch (error) {
      keep = true
      return {
        status: 'blocked' as const,
        reason: 'patch_check_failed',
        patchPath,
        detail: String(error),
      }
    }
    if (suppliedPatch === undefined || !readFileSync(suppliedPatch).equals(patch)) {
      keep = true
      return {
        status: 'ready' as const,
        reason: suppliedPatch === undefined ? 'patch_checked' : 'patch_regenerated',
        patchPath,
        paths: [...before.keys()],
      }
    }
    for (const [path, old] of before) {
      if (!same(old, fromWorktree(root, path))) {
        return { status: 'blocked' as const, reason: 'worktree_changed', path }
      }
    }
    try {
      git(root, [...applyArgs, '-'], 0, patch)
    } catch (error) {
      return { status: 'blocked' as const, reason: 'apply_failed', detail: String(error) }
    }
    return { status: 'needs_verification' as const, reason: 'patch_applied' }
  } finally {
    if (!keep) {
      rmSync(dir, { recursive: true, force: true })
    } else {
      rmSync(join(dir, 'patch-tree'), { recursive: true, force: true })
      rmSync(join(dir, 'merge'), { recursive: true, force: true })
    }
  }
}
