import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

import { expect, it, onTestFinished } from 'vitest'

it('按根单测实际静态值导入分别核对本地和 PR，裁剪模块后不再报告缺席测试', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verluma-direct-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const features = 'apps/api/src/features/'
  const path = features + 'users/example.ts'
  const core = features + 'users/core.test.ts'
  const optional = features + 'notices/extra.test.ts'
  const broken = features + 'users/broken.test.ts'
  const missing = features + 'users/missing.test.ts'
  const write = (file, text) => writeFile(join(root, file), text)
  await mkdir(join(root, 'scripts/verify'), { recursive: true })
  await mkdir(join(root, features, 'users'), { recursive: true })
  await mkdir(join(root, features, 'notices'), { recursive: true })
  await copyFile(
    resolve(import.meta.dirname, '../verify/compare-tests.ts'),
    join(root, 'scripts/verify/compare-tests.ts'),
  )
  await symlink(
    resolve(import.meta.dirname, '../../node_modules'),
    join(root, 'scripts/node_modules'),
    'junction',
  )
  await symlink(
    resolve(import.meta.dirname, '../template'),
    join(root, 'scripts/template'),
    'junction',
  )
  await write(
    'package.json',
    JSON.stringify({ type: 'module', imports: { '#features/*': './' + features + '*.ts' } }),
  )
  await write(
    'vitest.config.mjs',
    `import { resolve } from 'node:path'
     export default {
       resolve: { alias: { '@': resolve('apps/api/src') } },
       test: { include: ['apps/**/*.test.ts'] },
     }`,
  )
  await write(path, 'export type T = number\nexport const value = 1')
  await write(core, "import { value } from './example.ts'")
  await write(
    optional,
    `// 可选模块
     import { type T, value } from '#features/users/example'
     import * as example from '@/features/users/example'`,
  )
  await write(broken, "import { x from './example.ts'")
  await write(missing, "import { x } from '@/features/missing'")
  await write(
    features + 'users/noise.test.ts',
    `
    import type { T } from './example.ts'
    import { type T as U } from './example.ts'
    import './example.ts'
    const text = "import { value } from './example.ts'"
    const lazy = import('./example.ts')
  `,
  )
  await write(
    'compare.mjs',
    `import { compareTests } from './scripts/verify/compare-tests.ts'
     const result = await compareTests([{ path: '${path}', status: 'M' }], [process.argv.slice(2)])
     console.log(JSON.stringify(result.direct))`,
  )
  const compare = (...step) =>
    JSON.parse(
      execFileSync(process.execPath, ['compare.mjs', ...step], { cwd: root, encoding: 'utf8' }),
    )
  expect(compare('test', optional)).toEqual({
    imports: [
      { path, test: optional, specifier: '#features/users/example', line: 2 },
      { path, test: optional, specifier: '@/features/users/example', line: 3 },
      { path, test: core, specifier: './example.ts', line: 1 },
    ],
    outsidePlan: [core],
    prPlanned: 4,
    outsidePrPlan: [optional],
    unparsed: [broken],
    unresolved: [{ test: missing, specifier: '@/features/missing', line: 1 }],
  })
  expect(compare('test:scope', '--include', optional)).toMatchObject({
    outsidePlan: [],
    outsidePrPlan: [optional],
  })
  await unlink(join(root, 'scripts/template'))
  await unlink(join(root, optional))
  expect(compare('test', core)).toMatchObject({
    imports: [{ path, test: core }],
    outsidePlan: [],
    prPlanned: null,
    outsidePrPlan: null,
  })
})
