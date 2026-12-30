import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

import { Effect } from 'effect'

import { choose, isDeploymentFile, layout } from '../deploy/selection.mjs'
import { projectedFiles, projectTemplateFile } from '../dev/template-project.ts'
import { runScript, tryAsync, trySync } from '../effect-script.ts'
import { templateBaseline } from '../upgrade/verluma.ts'
import {
  adminComponentManifest,
  adminLocaleFiles,
  isProjectFile,
  isTransferSource,
} from './delivery.ts'
import {
  excludedModules,
  fixtureModules,
  guardExemptTables,
  renderInitialGuards,
  selectedModules,
  selectTemplateFiles,
} from './modules.mjs'

const source = await realpath(resolve(import.meta.dirname, '../..'))

function gitFiles(args: string[]) {
  return execFileSync('git', ['ls-files', '-z', ...args], { cwd: source, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
}

function sourceFiles() {
  // 只收录受支持的未跟踪源码与公开配置，避免收集开发机上的私有文件。
  const editedSources = gitFiles(['--others', '--exclude-standard']).filter(
    (file) =>
      isDeploymentFile(file) ||
      file.startsWith('libs/typst/') ||
      file.startsWith('apps/api/src/features/printing/templates/') ||
      file === 'apps/api/src/features/printing/examples/check.py' ||
      file === 'apps/api/src/features/printing/examples/README.md' ||
      file === 'apps/admin/e2e/printing.spec.ts' ||
      isTransferSource(file) ||
      (file.startsWith('apps/api/dev/deployment-check/') && fixtureModules(file).length > 0) ||
      /^apps\/api\/dev\/(?:(?:state|state-transfer|deployment|storage)-check|state-transfer)\.mjs$/.test(
        file,
      ) ||
      file === '.github/workflows/ci.yml' ||
      file === '.vite-hooks/pre-commit' ||
      file === 'vite.config.ts' ||
      file === 'apps/api/vite.config.ts' ||
      file === 'scripts/oxlint-verluma-plugin.test.mjs' ||
      file === 'scripts/dev/pty.py' ||
      file === 'scripts/splinter.sql' ||
      /^\.agents\/skills\/(?:extend-existing-feature|debug-runtime|add-optional-module|write-service-test|optimize-query)\/SKILL\.md$/.test(
        file,
      ) ||
      file === 'docs/third-party-notices.md' ||
      file === 'apps/api/src/features/approvals/README.md' ||
      /^apps\/api\/src\/features\/(?:[a-z][a-z0-9-]*\/){1,2}skills\/[a-z][a-z0-9-]*\/SKILL\.md$/.test(
        file,
      ) ||
      file === 'apps/admin/src/features/_approval-flow/README.md' ||
      adminLocaleFiles.has(file) ||
      file === adminComponentManifest ||
      /^apps\/admin\/src\/.+\.css$/.test(file) ||
      /^apps\/admin\/e2e\/(?:ai|approvals|external)-[\w-]+\.spec\.ts$/.test(file) ||
      /^apps\/admin\/e2e\/(?:user-email|detail-navigation|editor-dialog|list-navigation)\.spec\.ts$/.test(
        file,
      ) ||
      /^scripts\/(?:check-secrets|doctor|effect-script|setup)\.ts$/.test(file) ||
      /^scripts\/ai\/ai-eval(?:-dialogues)?(?:\.test\.mjs|\.ts)$/.test(file) ||
      file === 'scripts/ai/ai-eval-cases.json' ||
      file === 'scripts/ai/ai-eval-probe.mjs' ||
      file === 'apps/admin/scripts/generate-routes.ts' ||
      file === 'scripts/docker/smoke-api.ts' ||
      /^(?:(?:apps|libs)\/[^/]+\/(?:package\.json|(?:src|dev)\/.+\.(?:ts|tsx))|scripts\/(?:agent|context|dev|verify|upgrade|experiments|mcp|codegen)\/[^/]+\.(?:ts|mjs))$/.test(
        file,
      ),
  )
  return [...new Set([...gitFiles(['--cached']), ...editedSources])].filter(isProjectFile).sort()
}

function contains(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

async function statOrMissing(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function canonicalTarget(path: string): Promise<string> {
  const stat = await statOrMissing(path)
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('目标或其路径包含链接或非目录文件')
    }
    return realpath(path)
  }
  return join(await canonicalTarget(dirname(path)), basename(path))
}

const create = Effect.gen(function* () {
  const { values, positionals } = yield* trySync(() =>
    parseArgs({
      allowPositionals: true,
      options: {
        preset: { type: 'string', default: 'full' },
        out: { type: 'string' },
        without: { type: 'string' },
        interactive: { type: 'boolean' },
        state: { type: 'string' },
        storage: { type: 'string' },
        offline: { type: 'boolean' },
        split: { type: 'boolean' },
        cluster: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
      },
    }),
  )
  if (positionals.length !== 1 || positionals[0] !== 'create' || !values.out?.trim()) {
    return yield* Effect.fail(
      new Error(
        '用法：pnpm template create --out <目录> [--preset full|without-import-export] [--without 模块名,模块名] [--interactive] [--state redis|postgres] [--storage external|versitygw] [--offline] [--split] [--cluster] [--dry-run]',
      ),
    )
  }
  if (values.preset !== 'full' && values.preset !== 'without-import-export') {
    return yield* Effect.fail(new Error('未知的模板预设'))
  }
  const out = values.out
  const target = yield* tryAsync(() => canonicalTarget(resolve(out)))
  if (contains(source, target) || contains(target, source)) {
    return yield* Effect.fail(new Error('输出目录必须位于模板仓库之外'))
  }
  const existing = yield* tryAsync(() => statOrMissing(target))
  if (existing && (yield* tryAsync(() => readdir(target))).length) {
    return yield* Effect.fail(new Error('目标目录非空'))
  }
  const excluded = yield* trySync(() => excludedModules(values.without, values.preset))
  const selected = selectedModules(excluded)
  const selection = yield* tryAsync(() => choose(values))
  const plan = layout(selection)
  console.log(
    `生产预设 ${selection.state} + ${selection.storage}（${selection.offline ? '离线' : '联网'}）\n服务 ${plan.services.join(', ')}\n备份 ${plan.backup.join(', ')}`,
  )
  const files = yield* trySync(() => selectTemplateFiles(sourceFiles(), selected))
  console.log(
    `预设 ${values.preset}，排除模块：${[...excluded].join(', ') || '无'}\n目标 ${target}`,
  )
  if (values['dry-run']) {
    return
  }

  yield* tryAsync(() => mkdir(dirname(target), { recursive: true }))
  const stage = yield* Effect.acquireRelease(
    tryAsync(() => mkdtemp(join(dirname(target), '.verluma-template-'))),
    (directory) =>
      tryAsync(() => rm(directory, { recursive: true, force: true })).pipe(Effect.orDie),
  )
  yield* tryAsync(async () => {
    const lock = templateBaseline(source, selected)
    await writeFile(join(stage, 'verluma.lock'), JSON.stringify(lock, null, 2) + '\n')
    if (lock.sourceDirty) {
      console.warn(
        '模板工作树有未提交改动。verluma.lock 锚定 HEAD，交付的未提交改动会出现在本地差异中。',
      )
    }
    for (const file of files) {
      const from = join(source, file)
      const stat = lstatSync(from, { throwIfNoEntry: false })
      if (!stat) {
        continue
      } // 工作树中已删除、尚未提交的文件
      if (!stat.isFile() || relative(from, realpathSync(from)) !== '') {
        throw new Error(`模板源包含链接：${file}`)
      }
      const dest = join(stage, file)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(from, dest, constants.COPYFILE_EXCL)
    }
    // 模板仓库的生成器与矩阵校验只服务于发布；派生工程保留原有完整工程检查。
    await writeFile(
      join(stage, 'scripts/deploy/preset.json'),
      JSON.stringify(selection, null, 2) + '\n',
    )
    await Promise.all(
      projectedFiles
        .filter((path) => files.includes(path))
        .map(async (path) => {
          const file = join(stage, path)
          await writeFile(file, projectTemplateFile(path, await readFile(file), selected))
        }),
    )
    // 仅写入仓库自带的符号服务入口，避免携带本机 MCP 配置中的其他服务与凭证。
    await writeFile(
      join(stage, '.mcp.json'),
      '{\n  "mcpServers": {\n    "verluma-ts-symbols": {\n      "command": "node",\n      "args": ["scripts/mcp/ts-lsp-mcp.mjs"]\n    }\n  }\n}\n',
    )
    // 在暂存目录内用派生工程自身的 workspace 解析所有包。生成失败时目标目录保持原状。
    const run = (...args: string[]) => execFileSync('pnpm', args, { cwd: stage, stdio: 'inherit' })
    // 裁剪依赖时优先使用缓存，允许新环境补齐缺失的包元数据。正式安装仍要求冻结。
    if (
      !selected.has('ai') ||
      !selected.has('approvals') ||
      !selected.has('exports') ||
      !selected.has('external') ||
      !selected.has('printing')
    ) {
      run(
        'install',
        '--prefer-offline',
        '--lockfile-only',
        '--no-frozen-lockfile',
        '--ignore-scripts',
      )
    }
    // pnpm 收敛前会先校验完整旧锁。等不再引用已裁剪的包，才移除对应 catalog 和精确例外。
    const workspace = join(stage, 'pnpm-workspace.yaml')
    await writeFile(
      workspace,
      projectTemplateFile('pnpm-workspace.yaml', await readFile(workspace), selected),
    )
    run('install', '--frozen-lockfile')
    run('gen')
    run('--filter', '@verluma/authz', 'authz:sync')
    // 只在暂存目录分两次生成，让 SQL 和快照都在启用 pg_trgm 后才引入搜索索引。
    const authPath = join(stage, 'libs/db/src/schema/auth.ts')
    const auth = await readFile(authPath, 'utf8')
    const init = auth.replace(/^ *\/\/ migration:custom\r?\n[\s\S]*?^ *\/\/ endmigration\r?\n/m, '')
    if (init === auth) {
      throw new Error('未找到依赖 pg_trgm 的搜索索引声明')
    }
    await writeFile(authPath, init)
    run('--filter', '@verluma/db', 'db:generate', '--name', 'init')
    await writeFile(authPath, auth)
    run('--filter', '@verluma/db', 'db:generate', '--name', 'custom')
    const migrations = join(stage, 'libs/db/migrations')
    const custom = (await readdir(migrations)).find((name) => name.endsWith('_custom'))
    if (!custom) {
      throw new Error('未生成搜索索引迁移')
    }
    const guards = renderInitialGuards(
      projectTemplateFile(
        'scripts/template/initial-guards.sql',
        await readFile(join(import.meta.dirname, 'initial-guards.sql')),
        selected,
      ).toString('utf8'),
      guardExemptTables(selected),
    )
    const customSql = join(migrations, custom, 'migration.sql')
    await writeFile(
      customSql,
      [
        'CREATE EXTENSION IF NOT EXISTS pg_trgm;',
        '-- 搜索索引依赖上一步安装的扩展，此时初始迁移中的用户表仍为空表。\n' +
          '-- squawk-ignore require-concurrent-index-creation\n' +
          (await readFile(customSql, 'utf8')),
        guards,
      ].join('\n--> statement-breakpoint\n'),
    )
    run('--filter', '@verluma/db', 'db:comments:generate')
    run('--filter', '@verluma/admin', 'routes:generate')
    // pnpm 的本地 bin 与缓存记录了暂存路径，只交付可独立安装的源码。
    const dependencyDirs = [
      'node_modules',
      ...(
        await Promise.all(
          ['apps', 'libs'].map(async (dir) =>
            (await readdir(join(stage, dir))).map((pkg) => join(dir, pkg, 'node_modules')),
          ),
        )
      ).flat(),
    ]
    await Promise.all(
      dependencyDirs.map((dir) => rm(join(stage, dir), { recursive: true, force: true })),
    )
    if (existing) {
      await rmdir(target)
    } // 仅在交付时移除空目录；并发写入将导致此操作失败。
    await rename(stage, target)
  })
})

await runScript(Effect.scoped(create))
