import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

import { expect, it, onTestFinished } from 'vitest'

it('轻量模式即使有完整环境配置也跳过所有资源准备，完整模式按模块和预算准备', () => {
  const root = mkdtempSync(join(tmpdir(), 'verluma-prepare-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const script = join(root, 'scripts/dev/prepare.ts')
  mkdirSync(dirname(script), { recursive: true })
  copyFileSync(join(import.meta.dirname, '../dev/prepare.ts'), script)
  writeFileSync(join(root, '.env'), 'VERLUMA_TRANSFER_BUDGET={}\n')
  for (const path of [
    'libs/typst/scripts/prepare.ts',
    'libs/excelize/scripts/build.mjs',
    'scripts/dev/prepare-transfers.mjs',
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(
      join(root, path),
      "import { appendFileSync } from 'node:fs'; appendFileSync('calls', import.meta.filename)",
    )
  }
  const calls = join(root, 'calls')
  const run = (lite, budget, ...args) => {
    writeFileSync(calls, '')
    execFileSync(process.execPath, [script, ...args], {
      cwd: root,
      env: { ...process.env, VERLUMA_DEV_LITE: lite, VERLUMA_TRANSFER_BUDGET: budget },
    })
    return readFileSync(calls, 'utf8')
  }
  expect(run('1')).toBe('')
  expect(run('true')).toBe('')
  expect(run('0')).toContain('prepare-transfers')
  expect(run('0', '')).toContain('typst')
  expect(run('0', '')).not.toContain('prepare-transfers')
  rmSync(join(root, 'libs/excelize'), { recursive: true })
  const csv = join(root, 'libs/csv/scripts/build.mjs')
  mkdirSync(dirname(csv), { recursive: true })
  writeFileSync(csv, '')
  expect(run('0')).toContain('prepare-transfers')
  const context = join(root, 'apps/api/src/features/context-engine/module.ts')
  mkdirSync(dirname(context), { recursive: true })
  writeFileSync(context, '')
  writeFileSync(join(root, '.env'), 'CONTEXT_DATABASE_URL=example\nCONTEXT_DATABASE_ROLES={}\n')
  expect(run('0', '')).toContain('prepare-transfers')
  expect(run('0', '', '--worker')).toBe('')
  expect(run('0', '{}', '--worker')).toContain('prepare-transfers')
  rmSync(join(root, 'libs'), { recursive: true })
  expect(run('0')).toBe('')
}, 30000)

it('从离线发布包安装文件引擎，拒绝损坏文件并在缺包时回退源码构建', () => {
  const root = mkdtempSync(join(tmpdir(), 'verluma-transfers-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const script = join(root, 'scripts/dev/prepare-transfers.mjs')
  mkdirSync(dirname(script), { recursive: true })
  copyFileSync(join(import.meta.dirname, '../dev/prepare-transfers.mjs'), script)
  const write = (file, data) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), data)
  }
  for (const pkg of ['excelize', 'csv']) {
    write('libs/' + pkg + '/LICENSES.md', '许可')
    write(
      'libs/' + pkg + '/scripts/build.mjs',
      "import { appendFileSync } from 'node:fs'; appendFileSync('built', '" + pkg + "')",
    )
  }
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      write(
        'libs/excelize/bin/' +
          platform +
          '-' +
          arch +
          '/verluma-excelize' +
          (platform === 'win32' ? '.exe' : ''),
        platform + arch,
      )
    }
  }
  write('libs/csv/dist/csv.wasm', 'wasm')
  write('libs/csv/dist/csv-worker.mjs', 'worker')
  const run = (...args) =>
    execFileSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        VERLUMA_TRANSFERS_OFFLINE: '1',
        EXCELIZE_BIN_PATH: '',
        VERLUMA_CSV_ASSET_DIR: '',
      },
    })
  const tags = run('--pack').trim().split('\n')
  expect(tags).toHaveLength(2)
  const tag = tags.find((t) => t.startsWith('transfers-csv-'))
  expect(tag).toBeTruthy()
  const csv = join(root, 'libs/csv/dist')
  rmSync(csv, { recursive: true })
  rmSync(join(root, 'libs/excelize/bin'), { recursive: true })
  run()
  expect(readFileSync(join(csv, 'csv.wasm'), 'utf8')).toBe('wasm')
  const exe = process.platform === 'win32' ? 'verluma-excelize.exe' : 'verluma-excelize'
  expect(
    readFileSync(
      join(root, 'libs/excelize/bin', process.platform + '-' + process.arch, exe),
      'utf8',
    ),
  ).toBe(process.platform + process.arch)
  rmSync(join(root, 'libs/excelize'), { recursive: true })
  expect(run('--pack').trim()).toBe(tag)
  rmSync(csv, { recursive: true })
  run()
  expect(readFileSync(join(csv, 'csv.wasm'), 'utf8')).toBe('wasm')
  rmSync(csv, { recursive: true })
  write('dist/transfers/' + tag + '/csv.wasm', '损坏')
  run()
  expect(readFileSync(join(root, 'built'), 'utf8')).toBe('csv')
  expect(() => readFileSync(join(csv, 'csv.wasm'))).toThrow(/ENOENT/)
  rmSync(join(root, 'dist'), { recursive: true })
  run()
  expect(readFileSync(join(root, 'built'), 'utf8')).toBe('csvcsv')
})
