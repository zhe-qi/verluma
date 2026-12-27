import { spawnSync } from 'node:child_process'
import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import {
  isAncestor,
  readProjectLock,
  releaseCatalog,
  releaseDirectory,
  upstreamUrl,
  type ReleasedFix,
} from './upgrade-catalog.ts'
import { fixFiles, preparePatch } from './upgrade-patch.ts'
import { fromCommit, git, releaseTags, revision } from './verluma.ts'

const protocolVersion = 1
const usage = [
  'pnpm verluma updates [--upstream <模板仓库>] [--json]',
  'pnpm verluma patch <fix-id> [--apply <补丁> | --verify | --accept] [--upstream <模板仓库>] [--json]',
]

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function report(
  json: boolean,
  body: { status: string; reason: string; [key: string]: unknown },
  exitCode = 0,
) {
  process.exitCode = exitCode
  const result = { protocolVersion, ...body }
  if (json) {
    console.log(JSON.stringify(result))
  } else {
    console.log(JSON.stringify(result, null, 2))
  }
}

function upstream(root: string, supplied: string | undefined, temp: string) {
  if (supplied !== undefined) {
    return resolve(root, supplied)
  }
  const scriptRepo = resolve(import.meta.dirname, '../..')
  if (
    releaseTags(scriptRepo).some((tag) =>
      fromCommit(scriptRepo, `refs/tags/${tag}`, `${releaseDirectory}/${tag}.json`),
    )
  ) {
    return scriptRepo
  }
  const repo = join(temp, 'upstream.git')
  git(root, ['clone', '--bare', '--', upstreamUrl, repo])
  return repo
}

function asUpdate(
  fix: ReleasedFix,
  repo: string,
  lock: ReturnType<typeof readProjectLock>['lock'],
  modules: ReadonlySet<string>,
) {
  const { id, version, summary, requires, commits } = fix
  const fields = { id, version, summary, requires, commits: commits.map(({ sha }) => sha) }
  const missingModules = fix.modules.filter((module) => !modules.has(module))
  const record = lock.acceptedFixes?.find((item) => item.id === id)
  if (record) {
    if (
      record.version !== version ||
      JSON.stringify(record.commits) !== JSON.stringify(fields.commits)
    ) {
      throw new Error(`修复 ${id} 的采纳记录与发布清单不一致`)
    }
    return { ...fields, status: 'accepted', reason: 'recorded' }
  }
  if (missingModules.length) {
    return { ...fields, status: 'blocked', reason: 'missing_modules', modules: missingModules }
  }
  const { paths, generated } = fixFiles(fix, modules)
  if (paths.size === 0 && generated.size === 0) {
    return { ...fields, status: 'blocked', reason: 'no_delivered_files' }
  }
  // 发布清单已验证非空且各提交依次为祖先。基线包含末次提交即包含整项修复。
  if (isAncestor(repo, commits.at(-1)!.sha, lock.baselineCommit)) {
    if (lock.sourceDirty) {
      return { ...fields, status: 'available', reason: 'dirty_baseline' }
    }
    return { ...fields, status: 'accepted', reason: 'included_in_baseline' }
  }
  if (git(repo, ['merge-base', lock.baselineCommit, fix.releaseCommit], 1).status !== 0) {
    return { ...fields, status: 'blocked', reason: 'unrelated_history' }
  }
  return { ...fields, status: 'available', reason: 'applicable' }
}

function command(cwd: string, program: string, args: string[]) {
  const result = spawnSync(program, args, { cwd, stdio: ['ignore', 2, 2] })
  if (result.error) {
    return { error: message(result.error) }
  }
  if (result.status !== 0) {
    return { exitCode: result.status, signal: result.signal }
  }
}

function verifyFix(
  root: string,
  repo: string,
  fix: ReleasedFix,
  temp: string,
  generated: ReadonlySet<string>,
) {
  const verifications = []
  const checks = []
  if (generated.has('registry')) {
    checks.push({ label: '注册表生成结果', args: ['gen:check'] })
  }
  if (generated.has('cedar')) {
    checks.push({
      label: 'Cedar Schema 与策略',
      args: ['--filter', './libs/authz', 'authz:validate'],
    })
  }
  for (const { label, args } of checks) {
    const failure = command(root, 'pnpm', args)
    const next = { command: 'pnpm', args }
    if (failure) {
      return { label, failure, next, verifications }
    }
    verifications.push(label)
  }
  if (generated.has('routes')) {
    // 使用项目已安装的 TanStack 插件，在同一目录生成临时路由树以保留相对导入。
    const label = '管理端路由树'
    const script = `
      import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
      import { basename, join } from 'node:path'
      import { tanstackRouter } from '@tanstack/router-plugin/vite'
      import { resolveConfig } from 'vite'
      const scratch = mkdtempSync('src/.verluma-routes-')
      const output = join('src', basename(scratch) + '.ts')
      try {
        await resolveConfig({
          configFile: false,
          plugins: [tanstackRouter({ target: 'react', generatedRouteTree: output })],
        }, 'build')
        if (!readFileSync(output).equals(readFileSync('src/routeTree.gen.ts'))) {
          throw new Error('路由树和实际安装的文件路由不一致，请运行 routes:generate')
        }
      } finally {
        rmSync(output, { force: true })
        rmSync(scratch, { recursive: true, force: true })
      }
    `
    const failure = command(join(root, 'apps/admin'), process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ])
    if (failure) {
      return {
        label,
        failure,
        verifications,
        next: { command: 'pnpm', args: ['--filter', './apps/admin', 'routes:generate'] },
      }
    }
    verifications.push(label)
  }
  for (const [index, { label, script, args }] of fix.verify.entries()) {
    const file = join(temp, `verify-${index}${script.endsWith('.ts') ? '.mts' : '.mjs'}`)
    writeFileSync(file, fromCommit(repo, fix.releaseCommit, script)!.data)
    const failure = command(root, process.execPath, [file, ...args])
    if (failure) {
      return { label, failure, script, args, verifications }
    }
    verifications.push(label)
  }
  return { verifications }
}

async function recordAcceptance(
  root: string,
  repo: string,
  expected: ReturnType<typeof readProjectLock>['lock'],
  fix: ReleasedFix,
) {
  const mutex = git(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'verluma.accept.lock',
  ])
    .output.toString()
    .trim()
  let handle
  for (let retry = 0; ; retry += 1) {
    try {
      handle = openSync(mutex, 'wx', 0o600)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
      if (retry === 100) {
        return {
          status: 'blocked',
          reason: 'acceptance_busy',
          lockPath: mutex,
          detail: '另一进程正在写入采纳记录。若持锁进程已结束，确认后删除该临时锁并重试。',
        }
      }
      // 上一个进程释放采纳锁后才能重新尝试领取。
      // eslint-disable-next-line no-await-in-loop
      await setTimeout(50)
    }
  }
  let stage: string | undefined
  try {
    writeFileSync(handle, `${process.pid}\n`)
    const { lock, path, bytes } = readProjectLock(root)
    if (
      lock.baselineCommit !== expected.baselineCommit ||
      lock.baselineTree !== expected.baselineTree ||
      revision(repo, lock.baselineCommit, 'tree') !== lock.baselineTree ||
      lock.sourceDirty !== expected.sourceDirty ||
      JSON.stringify(lock.modules) !== JSON.stringify(expected.modules)
    ) {
      return { status: 'blocked', reason: 'baseline_changed' }
    }
    const commits = fix.commits.map(({ sha }) => sha)
    const record = lock.acceptedFixes?.find(({ id }) => id === fix.id)
    if (record) {
      if (
        record.version !== fix.version ||
        JSON.stringify(record.commits) !== JSON.stringify(commits)
      ) {
        throw new Error(`修复 ${fix.id} 的采纳记录与发布清单不一致`)
      }
      return { status: 'accepted', reason: 'recorded' }
    }
    stage = mkdtempSync(join(root, '.verluma-accept-'))
    const output = join(stage, 'verluma.lock')
    writeFileSync(
      output,
      JSON.stringify(
        {
          ...lock,
          acceptedFixes: [
            ...(lock.acceptedFixes ?? []),
            { id: fix.id, version: fix.version, commits },
          ],
        },
        null,
        2,
      ) + '\n',
      { mode: lstatSync(path).mode },
    )
    if (!readFileSync(path).equals(bytes)) {
      return { status: 'blocked', reason: 'lock_changed' }
    }
    renameSync(output, path)
    return { status: 'accepted', reason: 'recorded' }
  } finally {
    closeSync(handle)
    rmSync(mutex, { force: true })
    if (stage) {
      rmSync(stage, { recursive: true, force: true })
    }
  }
}

export async function runUpgrade(args: string[]) {
  const json = args.includes('--json')
  let fixId: string | undefined
  let temp: string | undefined
  try {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        upstream: { type: 'string' },
        json: { type: 'boolean' },
        apply: { type: 'string' },
        verify: { type: 'boolean' },
        accept: { type: 'boolean' },
      },
    })
    const [action, id] = positionals
    fixId = id
    const modes =
      Number(values.apply !== undefined) + Number(!!values.verify) + Number(!!values.accept)
    if (
      (action === 'updates' && (positionals.length !== 1 || modes)) ||
      (action === 'patch' && (positionals.length !== 2 || modes > 1))
    ) {
      const result = { status: 'error', reason: 'invalid_arguments', usage }
      return report(json, result, 1)
    }

    const root = realpathSync(process.cwd())
    const top = git(root, ['rev-parse', '--show-toplevel']).output.toString().trim()
    if (realpathSync(top) !== root) {
      throw new Error('请在派生项目 Git 根目录执行命令')
    }
    temp = mkdtempSync(join(tmpdir(), 'verluma-upgrade-'))
    const supplied = values.upstream ?? process.env.VERLUMA_UPSTREAM
    let repo: string | undefined
    let lock
    try {
      const loaded = readProjectLock(root)
      lock = loaded.lock
      repo = upstream(root, supplied, temp)
      if (
        revision(repo, lock.baselineCommit, 'commit') !== lock.baselineCommit ||
        revision(repo, lock.baselineCommit, 'tree') !== lock.baselineTree
      ) {
        throw new Error('基线 commit 与 tree 不匹配')
      }
    } catch (error) {
      const result = {
        status: 'blocked',
        reason: 'baseline_unverified',
        id,
        detail: message(error),
        next: {
          upstream: supplied !== undefined ? resolve(root, supplied) : undefined,
          upstreamUrl,
          steps: [
            '在完整上游克隆 fetch --tags，浅克隆先 fetch --unshallow。',
            '对照生成记录还原 verluma.lock，再用 --upstream 指定含基线提交的克隆。',
          ],
        },
      }
      return report(json, result, 2)
    }

    const { releases, fixes } = releaseCatalog(repo)
    if (!releases.length) {
      const result = {
        status: 'blocked',
        reason: 'no_published_manifest',
        id,
        next: { upstreamUrl, steps: ['获取包含修复清单的正式标签，再用 --upstream 指定该克隆。'] },
      }
      return report(json, result, 2)
    }

    const next = (subcommand: string, ...options: string[]) => ({
      command: process.execPath,
      args: [
        resolve(process.argv[1]!),
        subcommand,
        ...options,
        ...(supplied !== undefined ? ['--upstream', repo] : []),
        '--json',
      ],
    })
    const modules = new Set(lock.modules)
    const updates = new Map(
      [...fixes].map(([key, fix]) => [key, asUpdate(fix, repo, lock, modules)]),
    )
    // 有未提交改动的模板可能已带入修复，也可能撤回了它。先验行为，失败时再生成补丁。
    const firstStep = (key: string) =>
      updates.get(key)?.reason === 'dirty_baseline'
        ? next('patch', key, '--verify')
        : next('patch', key)
    if (action === 'updates') {
      const items = [...updates.values()].map((item) => {
        if (item.status !== 'available') {
          return item
        }
        const missing = item.requires.filter(
          (prerequisite) => updates.get(prerequisite)?.status !== 'accepted',
        )
        if (missing.length) {
          return {
            ...item,
            status: 'blocked',
            reason: 'missing_prerequisites',
            prerequisites: missing,
            next: firstStep(missing[0]!),
          }
        }
        return { ...item, next: firstStep(item.id) }
      })
      const result = {
        status: 'ok',
        reason: 'updates_listed',
        baseline: lock.baselineCommit,
        modules: lock.modules,
        releases,
        updates: items,
      }
      return report(json, result)
    }

    const fix = fixes.get(id!)
    if (!fix) {
      const result = { status: 'error', reason: 'unknown_fix', id, next: next('updates') }
      return report(json, result, 1)
    }
    const state = updates.get(fix.id)!
    if (state.status !== 'available') {
      return report(json, { ...state, next: next('updates') }, state.status === 'accepted' ? 0 : 2)
    }
    const missing = fix.requires.filter((key) => updates.get(key)?.status !== 'accepted')
    if (missing.length) {
      const result = {
        ...state,
        status: 'blocked',
        reason: 'missing_prerequisites',
        prerequisites: missing,
        next: firstStep(missing[0]!),
      }
      return report(json, result, 2)
    }

    const { generated } = fixFiles(fix, modules)
    const rebuild = [
      ...(generated.has('registry') ? [{ command: 'pnpm', args: ['gen'] }] : []),
      ...(generated.has('cedar')
        ? [{ command: 'pnpm', args: ['--filter', './libs/authz', 'authz:sync'] }]
        : []),
      ...(generated.has('routes')
        ? [{ command: 'pnpm', args: ['--filter', './apps/admin', 'routes:generate'] }]
        : []),
    ]
    const details = {
      ...state,
      rebuild,
      manual: fix.manual.filter(({ kind }) => generated.has(kind)),
      verify: fix.verify.map(({ label }) => label),
    }
    if (values.verify || values.accept) {
      const verification = verifyFix(root, repo, fix, temp, generated)
      if ('failure' in verification) {
        const result = {
          ...details,
          status: 'blocked',
          reason: 'verification_failed',
          verification,
          next: next('patch', fix.id),
        }
        return report(json, result, 2)
      }
      if (!values.accept) {
        const result = {
          ...details,
          status: 'needs_verification',
          reason: 'verified_awaiting_acceptance',
          verification,
          next: next('patch', fix.id, '--accept'),
        }
        return report(json, result)
      }
      const recorded = await recordAcceptance(root, repo, lock, fix)
      return report(
        json,
        { ...details, ...recorded, verification, next: next('updates') },
        recorded.status === 'accepted' ? 0 : 2,
      )
    }

    const result = preparePatch(
      root,
      repo,
      lock.baselineCommit,
      fix,
      modules,
      values.apply,
      lock.sourceDirty,
    )
    const followup =
      result.status === 'ready'
        ? next('patch', fix.id, '--apply', result.patchPath)
        : result.status === 'conflict' || result.status === 'needs_verification'
          ? next('patch', fix.id, '--verify')
          : next('patch', fix.id)
    return report(
      json,
      { ...details, ...result, next: followup },
      result.status === 'conflict' || result.status === 'blocked' ? 2 : 0,
    )
  } catch (error) {
    console.error(message(error))
    const result = { status: 'error', reason: 'command_failed', id: fixId, detail: message(error) }
    return report(json, result, 1)
  } finally {
    if (temp) {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}
