import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import {
  consoleVersion,
  consoleExecutable,
  installConsole,
} from '../../../scripts/dev/dev-console-binary.ts'

// 在临时用户目录验证打包结果，不读写开发者的安装缓存。
const root = await mkdtemp(join(tmpdir(), 'verluma-install-'))
const platform = `${process.platform}-${process.arch}`
const dir = resolve(import.meta.dirname, '../../../dist/dev-console', consoleVersion, platform)
const exe = process.platform === 'win32' ? 'verluma-dev-console.exe' : 'verluma-dev-console'
const file = join(dir, exe)
try {
  const hash = (await readFile(file + '.sha256', 'utf8')).trim()
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.match(await readFile(join(dir, 'THIRD-PARTY.txt'), 'utf8'), /^# ratatui .+\(MIT\)/m)
  assert.throws(() => installConsole(file, 'invalid', root), /SHA-256/)
  assert.deepEqual(await readdir(root), [])
  const installed = installConsole(file, hash, root)
  process.env.VERLUMA_DEV_CONSOLE_BIN = installed
  assert.equal(consoleExecutable(), installed)
  process.env.VERLUMA_DEV_CONSOLE_BIN = join(root, 'missing')
  assert.equal(consoleExecutable(), undefined)

  // 在无源码构建、无用户缓存的临时项目中还原首次执行 setup 的场景。
  delete process.env.VERLUMA_DEV_CONSOLE_BIN
  process.env.HOME = root
  process.env.USERPROFILE = root
  await Promise.all(
    ['scripts/dev/dev-console-binary.ts', 'libs/runtime/src/dev-channel.ts'].map(async (source) => {
      await mkdir(resolve(root, source, '..'), { recursive: true })
      await copyFile(resolve(import.meta.dirname, '../../..', source), join(root, source))
    }),
  )
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  const fresh = await import(pathToFileURL(join(root, 'scripts/dev/dev-console-binary.ts')).href)
  const prefix = `https://github.com/zhe-qi/verluma/releases/download/dev-console-v${consoleVersion}/${platform}-`
  let requests = 0
  let corrupt = true
  globalThis.fetch = async (url) => {
    requests++
    assert.ok(url.startsWith(prefix))
    const name = url.slice(prefix.length)
    assert.ok([exe, exe + '.sha256', 'LICENSE', 'THIRD-PARTY.txt'].includes(name))
    return new Response(corrupt && name === exe ? 'broken' : await readFile(join(dir, name)))
  }
  process.env.VERLUMA_DEV_CONSOLE_OFFLINE = '1'
  await assert.rejects(fresh.ensureConsole(), /离线模式/)
  assert.equal(requests, 0)
  delete process.env.VERLUMA_DEV_CONSOLE_OFFLINE
  await assert.rejects(fresh.ensureConsole(), /SHA-256/)
  assert.equal(fresh.consoleExecutable(), undefined)
  corrupt = false
  const cached = await fresh.ensureConsole()
  assert.equal(fresh.consoleExecutable(), cached)
  assert.equal(await fresh.ensureConsole(), cached)
  assert.equal(requests, 8)
  await writeFile(cached, 'broken')
  assert.equal(fresh.consoleExecutable(), undefined)
  const bundle = join(root, 'dist/dev-console', consoleVersion, platform)
  await mkdir(bundle, { recursive: true })
  await copyFile(file, join(bundle, exe))
  await copyFile(file + '.sha256', join(bundle, exe + '.sha256'))
  process.env.VERLUMA_DEV_CONSOLE_OFFLINE = '1'
  assert.equal(await fresh.ensureConsole(), cached)
  assert.equal(fresh.consoleExecutable(), cached)
  assert.equal(requests, 8)
} finally {
  await rm(root, { recursive: true, force: true })
}
