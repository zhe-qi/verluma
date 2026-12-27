import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { fromCommit, git, releaseTags, revision } from './verluma.ts'

const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const releasePattern = /^v?\d+\.\d+\.\d+$/
export const upstreamUrl = 'https://github.com/zhe-qi/verluma.git'
export const releaseDirectory = 'scripts/template/releases'
export const generatedKinds = ['registry', 'routes', 'cedar', 'migration', 'dependencies'] as const

type GeneratedKind = (typeof generatedKinds)[number]
export type FileRule = { kind: 'source' | GeneratedKind; modules: string[]; anyOf?: string[] }
export type Change = { path: string; before: FileRule | null; after: FileRule | null }
export type Verification = { label: string; script: string; args: string[] }
export type Fix = {
  id: string
  summary: string
  modules: string[]
  requires: string[]
  commits: { sha: string; files: Change[] }[]
  manual: { kind: GeneratedKind; instruction: string }[]
  verify: Verification[]
}
export type Release = { protocolVersion: 1; version: string; fixes: Fix[] }
export type ReleasedFix = Fix & { version: string; releaseCommit: string }

type Acceptance = { id: string; version: string; commits: string[] }
type ProjectLock = {
  baselineCommit: string
  baselineTree: string
  baselineTag: string | null
  sourceDirty: boolean
  modules: string[]
  acceptedFixes?: Acceptance[]
}

export function isAncestor(repo: string, base: string, target: string) {
  return git(repo, ['merge-base', '--is-ancestor', base, target], 1).status === 0
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

export function safePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    !path.includes('\0') &&
    !path.includes('\\') &&
    path
      .split('/')
      .every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  )
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && shaPattern.test(value)
}

function isRelease(value: unknown): value is string {
  return typeof value === 'string' && releasePattern.test(value)
}

export function readProjectLock(root: string) {
  const path = join(root, 'verluma.lock')
  if (!lstatSync(path).isFile()) {
    throw new Error('verluma.lock 必须是项目根目录内的普通文件')
  }
  const bytes = readFileSync(path)
  const lock: unknown = JSON.parse(bytes.toString())
  if (
    !object(lock) ||
    !isSha(lock.baselineCommit) ||
    !isSha(lock.baselineTree) ||
    !(lock.baselineTag === null || isRelease(lock.baselineTag)) ||
    typeof lock.sourceDirty !== 'boolean' ||
    !strings(lock.modules) ||
    !lock.modules.every(isId) ||
    (lock.acceptedFixes !== undefined &&
      (!Array.isArray(lock.acceptedFixes) ||
        !lock.acceptedFixes.every(
          (record: unknown) =>
            object(record) &&
            isId(record.id) &&
            isRelease(record.version) &&
            strings(record.commits) &&
            record.commits.length > 0 &&
            record.commits.every(isSha),
        ) ||
        new Set(lock.acceptedFixes.map(({ id }) => id)).size !== lock.acceptedFixes.length))
  ) {
    throw new Error('verluma.lock 的基线或采纳记录格式无效')
  }
  return { path, bytes, lock: lock as ProjectLock }
}

function isGeneratedKind(value: unknown): value is GeneratedKind {
  return typeof value === 'string' && generatedKinds.some((kind) => kind === value)
}

function validRule(rule: unknown) {
  return (
    rule === null ||
    (object(rule) &&
      (rule.kind === 'source' || isGeneratedKind(rule.kind)) &&
      strings(rule.modules) &&
      rule.modules.every(isId) &&
      (rule.anyOf === undefined ||
        (strings(rule.anyOf) && rule.anyOf.length > 0 && rule.anyOf.every(isId))))
  )
}

export function changedPaths(repo: string, sha: string) {
  // 用删除与新增表达重命名，让两端各自按所属版本的模块规则处理。
  return git(repo, ['diff', '--no-renames', '--name-only', '-z', sha + '^', sha, '--'])
    .output.toString('utf8')
    .split('\0')
    .filter(Boolean)
}

function singleParentCommit(repo: string, sha: string) {
  // rev-list 同时给出解析后的提交和全部父提交，拒绝标签对象、根提交和合并提交。
  const parts = git(repo, ['rev-list', '--parents', '-n', '1', sha, '--'])
    .output.toString()
    .trim()
    .split(' ')
  return parts[0] === sha && parts.length === 2
}

export function validateRelease(
  repo: string,
  release: unknown,
  version: string,
  target: string,
): asserts release is Release {
  if (
    !object(release) ||
    release.protocolVersion !== 1 ||
    !isRelease(version) ||
    release.version !== version ||
    !Array.isArray(release.fixes) ||
    release.fixes.length === 0
  ) {
    throw new Error(`发布清单版本无效：${version}`)
  }
  for (const fix of release.fixes as unknown[]) {
    if (
      !object(fix) ||
      !isId(fix.id) ||
      typeof fix.summary !== 'string' ||
      !fix.summary.trim() ||
      !strings(fix.modules) ||
      !fix.modules.every(isId) ||
      !strings(fix.requires) ||
      !fix.requires.every(isId) ||
      !Array.isArray(fix.commits) ||
      !fix.commits.length ||
      !Array.isArray(fix.manual) ||
      fix.manual.some(
        (step: unknown) =>
          !object(step) ||
          !isGeneratedKind(step.kind) ||
          typeof step.instruction !== 'string' ||
          !step.instruction.trim(),
      ) ||
      !Array.isArray(fix.verify) ||
      !fix.verify.length
    ) {
      throw new Error(`修复清单字段无效：${version}/${object(fix) ? String(fix.id) : '?'}`)
    }
    for (const check of fix.verify as unknown[]) {
      if (
        !object(check) ||
        typeof check.label !== 'string' ||
        !check.label.trim() ||
        !strings(check.args) ||
        !safePath(check.script) ||
        !check.script.startsWith('scripts/template/verify-fixes/') ||
        !/\.(?:mjs|ts)$/.test(check.script) ||
        fromCommit(repo, target, check.script)?.mode !== '100644'
      ) {
        throw new Error(`缺少有效的验收脚本：${fix.id}`)
      }
    }
    let previous: string | undefined
    for (const entry of fix.commits as unknown[]) {
      if (
        !object(entry) ||
        !isSha(entry.sha) ||
        !singleParentCommit(repo, entry.sha) ||
        !isAncestor(repo, entry.sha, target) ||
        (previous && (entry.sha === previous || !isAncestor(repo, previous, entry.sha))) ||
        !Array.isArray(entry.files) ||
        entry.files.some(
          (file: unknown) =>
            !object(file) ||
            !safePath(file.path) ||
            !validRule(file.before) ||
            !validRule(file.after),
        )
      ) {
        throw new Error(
          `发布引用无效或不在发布历史中：${fix.id}/${object(entry) ? String(entry.sha) : '?'}`,
        )
      }
      const actual = changedPaths(repo, entry.sha)
      const files = entry.files as Change[]
      if (JSON.stringify(actual) !== JSON.stringify(files.map(({ path }) => path))) {
        throw new Error(`交付元数据未覆盖提交的全部路径：${fix.id}/${entry.sha}`)
      }
      for (const { before, after } of files) {
        for (const rule of [before, after]) {
          if (
            (rule?.kind === 'migration' || rule?.kind === 'dependencies') &&
            !fix.manual.some(({ kind }) => kind === rule.kind)
          ) {
            throw new Error(`修复 ${fix.id} 需要声明 ${rule.kind} 的增量步骤`)
          }
        }
      }
      previous = entry.sha
    }
  }
}

export function validateDependencies(fixes: readonly ReleasedFix[]) {
  const byId = new Map(fixes.map((fix) => [fix.id, fix]))
  if (byId.size !== fixes.length) {
    throw new Error('发布清单含重复修复 ID')
  }
  const visited = new Set<string>()
  function visit(id: string, visiting: Set<string>) {
    if (visited.has(id)) {
      return
    }
    if (visiting.has(id)) {
      throw new Error(`前置修复存在循环：${id}`)
    }
    const fix = byId.get(id)
    if (!fix) {
      throw new Error(`发布清单缺少前置修复：${id}`)
    }
    visiting.add(id)
    for (const dependency of fix.requires) {
      visit(dependency, visiting)
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const { id } of fixes) {
    visit(id, new Set())
  }
  return byId
}

export function releaseCatalog(repo: string) {
  const fixes: ReleasedFix[] = []
  const releases: string[] = []
  for (const version of releaseTags(repo)) {
    const releaseCommit = revision(repo, `refs/tags/${version}`, 'commit')
    const file = fromCommit(repo, releaseCommit, `${releaseDirectory}/${version}.json`)
    if (!file) {
      continue
    }
    const release: unknown = JSON.parse(file.data.toString())
    validateRelease(repo, release, version, releaseCommit)
    for (const fix of release.fixes) {
      fixes.push({ ...fix, version, releaseCommit })
    }
    releases.push(version)
  }
  return { releases, fixes: validateDependencies(fixes) }
}
