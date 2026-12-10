import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import {
  appendFile,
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

import { templateBaseline } from '../dev/verluma.ts'
import { runScript, tryAsync, trySync } from '../effect-script.ts'
import {
  excludedModules,
  guardExemptTables,
  renderInitialGuards,
  selectedModules,
  selectTemplateFiles,
} from './modules.mjs'

const source = await realpath(resolve(import.meta.dirname, '../..'))
const adminComponentManifest = 'apps/admin/component-manifest.json'
const rootFiles = new Set([
  '.github/workflows/ci.yml',
  '.dockerignore',
  '.editorconfig',
  '.env.example',
  '.gitignore',
  '.gitleaksignore',
  '.oxfmtrc.json',
  '.oxlintrc.json',
  '.squawk.toml',
  '.vite-hooks/pre-commit',
  'AGENTS.md',
  'Dockerfile',
  'LICENSE',
  'README.md',
  'README.en.md',
  'docker-compose.yml',
  'knip.json',
  'llms.txt',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'stryker.config.mjs',
  'tsconfig.base.json',
  'tsconfig.json',
  'vite.config.ts',
  'vitest.config.ts',
])
const adminLocaleFiles = new Set([
  'apps/admin/messages/en.json',
  'apps/admin/messages/zh-CN.json',
  'apps/admin/project.inlang/paraglide.config.ts',
  'apps/admin/project.inlang/settings.json',
  'apps/admin/project.inlang/cache/plugins/xf4mth017lm1',
  'apps/admin/vitest.setup.ts',
])

function isProjectFile(file: string) {
  if (rootFiles.has(file) || adminLocaleFiles.has(file)) {
    return true
  }
  if (file === 'apps/admin/.env.example' || file === 'apps/admin/.gitignore') {
    return true
  }
  if (!/^(apps|libs|scripts|docs|docker|\.agents\/skills)\//.test(file)) {
    return false
  }
  if (
    file.startsWith('scripts/template/') ||
    file.startsWith('scripts/temp/') ||
    file.startsWith('apps/docs/')
  ) {
    return false
  }
  if (
    file
      .split('/')
      .some(
        (part, i) =>
          (part.startsWith('.') && !(i === 0 && part === '.agents')) ||
          [
            'dist',
            'coverage',
            'node_modules',
            'reports',
            'test-results',
            'playwright-report',
          ].includes(part),
      )
  ) {
    return false
  }
  // 业务包中的 JSON 按公开文件白名单交付，避免打包本机服务账号等配置。
  if (file.endsWith('.json')) {
    return (
      /^(?:apps|libs)\/[^/]+\/(?:package|tsconfig(?:\.[a-z]+)?)\.json$/.test(file) ||
      [
        'apps/admin/components.json',
        adminComponentManifest,
        'libs/db/skills-lock.json',
        'scripts/ai-eval-cases.json',
      ].includes(file)
    )
  }
  return (
    /\.(?:ts|tsx|mjs|md|css|html|sql|cedar|conf|svg|png|jpg|webp|ico)$/.test(file) ||
    basename(file) === 'Dockerfile'
  )
}

function gitFiles(args: string[]) {
  return execFileSync('git', ['ls-files', '-z', ...args], { cwd: source, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
}

function sourceFiles() {
  // 只收录受支持的未跟踪源码与公开配置，避免收集开发机上的私有文件。
  const editedSources = gitFiles(['--others', '--exclude-standard']).filter(
    (file) =>
      file === '.github/workflows/ci.yml' ||
      file === '.vite-hooks/pre-commit' ||
      file === 'vite.config.ts' ||
      file === 'apps/api/vite.config.ts' ||
      file === 'scripts/oxlint-verluma-plugin.test.mjs' ||
      file === 'docs/third-party-notices.md' ||
      adminLocaleFiles.has(file) ||
      file === adminComponentManifest ||
      /^scripts\/(?:ai-eval|check-secrets|doctor|effect-script|setup)\.ts$/.test(file) ||
      file === 'apps/admin/scripts/generate-routes.ts' ||
      file === 'scripts/docker/smoke-api.ts' ||
      /^(?:(?:apps|libs)\/[^/]+\/(?:package\.json|(?:src|dev)\/.+\.(?:ts|tsx))|scripts\/(?:dev|mcp|codegen)\/[^/]+\.(?:ts|mjs))$/.test(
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
        'dry-run': { type: 'boolean' },
      },
    }),
  )
  if (positionals.length !== 1 || positionals[0] !== 'create' || !values.out?.trim()) {
    return yield* Effect.fail(
      new Error(
        '用法：pnpm template create --out <目录> [--preset full|without-import-export] [--without ai,ops,departments,exports,imports] [--dry-run]',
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
    const pkgPath = join(stage, 'package.json')
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
    if (!selected.has('ai')) {
      delete pkg.scripts['ai:eval']
    }
    delete pkg.scripts.template
    delete pkg.scripts['template:check']
    delete pkg.scripts['test:scope']
    pkg.scripts['check:ci'] = pkg.scripts['check:ci'].replace(' && pnpm template:check', '')
    await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
    await Promise.all(
      ['README.md', 'README.en.md'].map(async (name) => {
        const readme = join(stage, name)
        const readmeText = await readFile(readme, 'utf8')
        await writeFile(
          readme,
          readmeText.replace(/<!-- template:start -->[\s\S]*?<!-- template:end -->\n\n/, ''),
        )
      }),
    )
    // 仅写入仓库自带的符号服务入口，避免携带本机 MCP 配置中的其他服务与凭证。
    await writeFile(
      join(stage, '.mcp.json'),
      '{\n  "mcpServers": {\n    "verluma-ts-symbols": {\n      "command": "node",\n      "args": ["scripts/mcp/ts-lsp-mcp.mjs"]\n    }\n  }\n}\n',
    )
    // 在暂存目录内用派生工程自身的 workspace 解析所有包。生成失败时目标目录保持原状。
    const run = (...args: string[]) => execFileSync('pnpm', args, { cwd: stage, stdio: 'inherit' })
    run('install', '--frozen-lockfile')
    run('gen')
    run('--filter', '@verluma/authz', 'authz:sync')
    run('--filter', '@verluma/db', 'db:generate', '--name', 'initial')
    // Drizzle 未表达 FORCE RLS 与 updated_at 触发器。仅给这份新工程的初始迁移追加原生 SQL。
    const migrations = join(stage, 'libs/db/migrations')
    const [initial] = await readdir(migrations)
    if (!initial) {
      throw new Error('未生成初始迁移')
    }
    const guards = renderInitialGuards(
      await readFile(join(import.meta.dirname, 'initial-guards.sql'), 'utf8'),
      guardExemptTables(selected),
    )
    await appendFile(
      join(migrations, initial, 'migration.sql'),
      '\n--> statement-breakpoint\n' + guards,
    )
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
