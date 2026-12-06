import { execFileSync } from 'node:child_process'
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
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
import process from 'node:process'
import { parseArgs } from 'node:util'

const source = await realpath(resolve(import.meta.dirname, '../..'))
const rootFiles = new Set([
  '.github/workflows/ci.yml',
  '.dockerignore',
  '.editorconfig',
  '.env.example',
  '.gitignore',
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
const exclusivePaths = [
  'scripts/dev/smoke-export.mjs',
  'apps/admin/src/features/system/exports/',
  'apps/admin/src/features/system/imports/',
  'apps/admin/src/routes/_authenticated/system/exports.tsx',
  'apps/api/src/features/exports/',
  'apps/api/src/features/imports/',
  'apps/api/src/http/plugins/a2a.plugin.ts',
  'apps/api/src/infra/spreadsheet.ts',
  'apps/api/src/infra/spreadsheet.test.ts',
  'libs/contract/src/domains/exports/',
  'libs/contract/src/domains/imports/',
]
const adminLocaleFiles = new Set([
  'apps/admin/messages/en.json',
  'apps/admin/messages/zh-CN.json',
  'apps/admin/project.inlang/paraglide.config.ts',
  'apps/admin/project.inlang/settings.json',
  'apps/admin/vitest.setup.ts',
])

function isExclusive(file) {
  return exclusivePaths.some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path))
}

function isProjectFile(file) {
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
  // 业务包中的 JSON 只发布构建配置与已知派生文件，避免打包本机服务账号等配置。
  if (file.endsWith('.json')) {
    return (
      /^(?:apps|libs)\/[^/]+\/(?:package|tsconfig(?:\.[a-z]+)?)\.json$/.test(file) ||
      [
        'apps/admin/components.json',
        'libs/authz/cedar.schema.json',
        'libs/db/skills-lock.json',
        'scripts/ai-eval-cases.json',
      ].includes(file) ||
      /^libs\/db\/migrations\/[^/]+\/snapshot\.json$/.test(file)
    )
  }
  return (
    /\.(?:ts|tsx|mjs|md|css|html|sql|cedar|conf|svg|png|jpg|webp|ico)$/.test(file) ||
    basename(file) === 'Dockerfile'
  )
}

function gitFiles(args) {
  return execFileSync('git', ['ls-files', '-z', ...args], { cwd: source, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
}

async function sourceFiles() {
  // 允许在工作树试生成新切片、管理台翻译和数据库迁移，防止新源码与数据库结构脱节。
  const editedSources = gitFiles(['--others', '--exclude-standard']).filter(
    (file) =>
      file === '.github/workflows/ci.yml' ||
      file === '.vite-hooks/pre-commit' ||
      file === 'vite.config.ts' ||
      file === 'apps/api/vite.config.ts' ||
      file === 'scripts/oxlint-verluma-plugin.test.mjs' ||
      file === 'docs/third-party-notices.md' ||
      adminLocaleFiles.has(file) ||
      /^libs\/db\/migrations\/[^/]+\/(?:migration\.sql|snapshot\.json)$/.test(file) ||
      /^(?:(?:apps|libs)\/[^/]+\/(?:package\.json|src\/.+\.(?:ts|tsx))|scripts\/dev\/[^/]+\.ts|scripts\/(?:dev|mcp|codegen)\/[^/]+\.mjs)$/.test(
        file,
      ),
  )
  return [...new Set([...gitFiles(['--cached']), ...editedSources])].filter(isProjectFile).sort()
}

function contains(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

async function statOrMissing(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function canonicalTarget(path) {
  const stat = await statOrMissing(path)
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('目标或其路径包含链接或非目录文件')
    }
    return realpath(path)
  }
  return join(await canonicalTarget(dirname(path)), basename(path))
}

// 共享文件中的大段专属流程随能力一起裁剪，保持函数体和集成测试只有一份源码。
function renderSource(text, slim, file) {
  let optional = false
  const lines = []
  for (const line of text.split('\n')) {
    if (line.trim() === '// #region template:import-export') {
      if (optional) {
        throw new Error(`模板区块嵌套：${file}`)
      }
      optional = true
    } else if (line.trim() === '// #endregion template:import-export') {
      if (!optional) {
        throw new Error(`模板区块结束标记多余：${file}`)
      }
      optional = false
    } else if (!slim || !optional) {
      lines.push(line)
    }
  }
  if (optional) {
    throw new Error(`模板区块缺少结束标记：${file}`)
  }
  return lines.join('\n')
}

async function create() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      preset: { type: 'string', default: 'full' },
      out: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  })
  if (positionals.length !== 1 || positionals[0] !== 'create' || !values.out?.trim()) {
    throw new Error(
      '用法：pnpm template create --out <目录> [--preset full|without-import-export] [--dry-run]',
    )
  }
  if (!['full', 'without-import-export'].includes(values.preset)) {
    throw new Error('未知的模板预设')
  }
  const target = await canonicalTarget(resolve(values.out))
  if (contains(source, target) || contains(target, source)) {
    throw new Error('输出目录必须位于模板仓库之外')
  }
  const existing = await statOrMissing(target)
  if (existing && (await readdir(target)).length) {
    throw new Error('目标目录非空')
  }
  const slim = values.preset === 'without-import-export'
  const files = (await sourceFiles()).filter((file) => !slim || !isExclusive(file))
  console.log(`预设 ${values.preset}\n目标 ${target}\n复制项目文件，保留文件存储、审计与 Webhook。`)
  if (slim) {
    console.log('裁剪业务导入导出的源码、路由、权限、任务、页面和依赖，沿用既有数据库迁移。')
  }
  if (values['dry-run']) {
    return
  }

  await mkdir(dirname(target), { recursive: true })
  const stage = await mkdtemp(join(dirname(target), '.verluma-template-'))
  try {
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
      if (/\.(?:ts|tsx|mjs|md|json|yaml)$/.test(file)) {
        writeFileSync(
          dest,
          renderSource(readFileSync(from, 'utf8').replaceAll('\r\n', '\n'), slim, file),
          {
            flag: 'wx',
          },
        )
      } else {
        copyFileSync(from, dest, constants.COPYFILE_EXCL)
      }
    }
    // 模板仓库的生成器与矩阵校验只服务于发布；派生工程保留原有完整工程检查。
    const pkgPath = join(stage, 'package.json')
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
    delete pkg.scripts.template
    delete pkg.scripts['template:check']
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
    if (slim) {
      execFileSync(
        'git',
        [
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.eol=lf',
          '-c',
          'apply.whitespace=nowarn',
          'apply',
          '--no-index',
          join(import.meta.dirname, 'without-import-export.patch'),
        ],
        {
          cwd: stage,
          stdio: 'inherit',
          env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(stage) },
        },
      )
      // 裁剪 imports/exports 目录后重算自动生成注册表，避免补丁手工维护 .gen.ts 胶水。
      execFileSync(
        process.execPath,
        [join(source, 'libs/registry-plugin/src/cli.ts'), '--root', stage],
        { cwd: source, stdio: 'inherit' },
      )
    }
    if (existing) {
      await rmdir(target)
    } // 仅在交付时移除空目录；并发写入将导致此操作失败。
    await rename(stage, target)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
try {
  await create()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
