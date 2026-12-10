import { execFileSync, execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { afterAll, beforeAll, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../..')
let workspace

function create(...args) {
  return execFileSync(
    process.execPath,
    [join(import.meta.dirname, 'create.ts'), 'create', ...args],
    { encoding: 'utf8' },
  )
}

beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'verluma-presets-'))
})
afterAll(async () => {
  if (workspace) {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 350 })
  }
})

it('预览无写入，拒绝源目录、嵌套目录和非空目标', async () => {
  const preview = join(workspace, 'preview')
  expect(create('--out', preview, '--dry-run')).toContain('full')
  expect(existsSync(preview)).toBe(false)
  for (const invalid of [root, join(root, 'nested-template')]) {
    expect(() => create('--out', invalid)).toThrow(/输出目录必须位于模板仓库之外/)
  }
  expect(() => create('--out', preview, '--without', 'unknown')).toThrow(/未知的可选模块/)
  const occupied = join(workspace, 'occupied')
  await mkdir(occupied)
  await writeFile(join(occupied, 'keep'), '用户文件')
  expect(() => create('--out', occupied)).toThrow(/目标目录非空/)
  expect(await readFile(join(occupied, 'keep'), 'utf8')).toBe('用户文件')
})

it.each(['full', 'without-import-export'])('%s 派生工程可独立安装、生成并校验', async (preset) => {
  const cwd = join(workspace, preset)
  await mkdir(cwd)
  create('--out', cwd, '--preset', preset)
  for (const privatePath of [
    '.env',
    '.git',
    '.logs',
    '.vscode',
    'node_modules',
    'scripts/template',
  ]) {
    expect(existsSync(join(cwd, privatePath))).toBe(false)
  }
  expect(existsSync(join(cwd, '.env.example'))).toBe(true)
  for (const asset of [
    'apps/admin/public/images/login-glass.webp',
    'docs/third-party-notices.md',
    '.github/workflows/ci.yml',
    '.vite-hooks/pre-commit',
    'apps/api/vite.config.ts',
    '.gitleaksignore',
    'apps/admin/project.inlang/cache/plugins/xf4mth017lm1',
    'vite.config.ts',
  ]) {
    expect(existsSync(join(cwd, asset))).toBe(true)
  }
  // 使用派生工程自己的锁文件、依赖和工作目录。
  execSync('pnpm install --frozen-lockfile', { cwd, stdio: 'inherit' })
  expect(execSync('pnpm rename my-app --dry-run', { cwd, encoding: 'utf8' })).toContain('将更新')
  expect(existsSync(join(cwd, 'scripts/dev/start.ts'))).toBe(true)
  const devPlan = JSON.parse(
    execSync(
      'pnpm exec vp run --parallel --no-cache --fail-if-no-match --filter=@verluma/api --filter=@verluma/admin --dry-run --json dev',
      { cwd, encoding: 'utf8' },
    ),
  )
  expect(Object.keys(devPlan.plan).toSorted()).toEqual(['apps/admin#dev', 'apps/api#dev'])
  for (const command of [
    'pnpm check:ci',
    'pnpm --filter @verluma/api build',
    'pnpm --filter @verluma/admin build',
  ]) {
    execSync(command, { cwd, stdio: 'inherit' })
  }
  for (const policy of ['baseline.cedar', 'templates.cedar']) {
    expect(existsSync(join(cwd, 'apps/api/dist/policies', policy))).toBe(true)
  }
  expect(await readFile(join(cwd, 'pnpm-lock.yaml'), 'utf8')).toEqual(
    await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'),
  )
  const probe = `
    import {adminContract, ACTIONS} from './libs/contract/src/index.ts'
    import {createAppHatchetTasks} from './apps/api/src/composition/tasks.ts'
    console.log(JSON.stringify({modules:Object.keys(adminContract),permissions:Object.keys(ACTIONS),tasks:createAppHatchetTasks().map(task=>task.name)}))
  `
  const inspect = (dir) =>
    JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
        cwd: dir,
        encoding: 'utf8',
      }),
    )
  const full = inspect(root)
  const retained = inspect(cwd)
  const slim = preset === 'without-import-export'
  expect(retained.modules).toEqual(
    full.modules.filter((name) => !slim || !['imports', 'exports'].includes(name)),
  )
  expect(retained.permissions).toEqual(
    full.permissions.filter((name) => !slim || !/^(import|export):/.test(name)),
  )
  expect(retained.tasks).toEqual(
    full.tasks.filter((name) => !slim || !/^system\.(imports?|exports?)\./.test(name)),
  )
  for (const name of ['imports', 'exports']) {
    expect(existsSync(join(cwd, 'apps/api/src/features', name))).toBe(!slim)
  }
  if (slim) {
    execSync('pnpm slice template-probe --group acceptance --label 验收示例 --wire', {
      cwd,
      stdio: 'inherit',
    })
    for (const command of [
      'pnpm gen:check',
      'pnpm typecheck',
      'pnpm --filter @verluma/authz authz:validate',
      'pnpm exec vp test run template-probe',
    ]) {
      execSync(command, { cwd, stdio: 'inherit' })
    }
  }
  const expectedModules = slim ? [...retained.modules, 'templateProbe'] : retained.modules
  expect(inspect(cwd).modules.toSorted()).toEqual(expectedModules.toSorted())
})
