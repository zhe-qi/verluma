import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { expect, it, onTestFinished, vi } from 'vitest'

import { devAssets, embeddedAssets } from './hatchet-assets.ts'
import { selectDevHatchet } from './hatchet-embedded.ts'

it('普通开发默认使用 Embedded，保留明确指定的真实引擎并拒绝测试替身', () => {
  const env = {
    NODE_ENV: 'development',
    HATCHET_CLIENT_TOKEN: '本地令牌',
    no_proxy: 'internal',
  }
  selectDevHatchet(env)
  expect(env).toMatchObject({
    HATCHET_PROVIDER: 'embedded',
    HATCHET_CLIENT_TOKEN: '',
    no_grpc_proxy: 'internal,localhost,127.0.0.1',
  })
  const external = {
    ...env,
    HATCHET_PROVIDER: 'real',
    APP_ROLE: 'worker',
    HATCHET_CLIENT_TOKEN: '外部令牌',
  }
  selectDevHatchet(external)
  expect(external).toMatchObject({ HATCHET_PROVIDER: 'real', HATCHET_CLIENT_TOKEN: '外部令牌' })
  expect(() => selectDevHatchet({ ...env, HATCHET_PROVIDER: 'stub' })).toThrow('dev:lite')
  expect(() => selectDevHatchet({ ...env, APP_ROLE: 'api' })).toThrow('仅支持单进程开发模式')
  expect(() => selectDevHatchet({ ...env, NODE_ENV: 'production' })).toThrow('仅支持单进程开发模式')
})

it('离线启动缺失和损坏的文件均明确失败，保留用户文件，禁止不受支持的平台或相对路径', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verluma-hatchet-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const assets = embeddedAssets(root, 'darwin', 'arm64')
  await expect(assets.prepare(true)).rejects.toThrow('缺少 Hatchet 离线文件')
  await mkdir(dirname(assets.pgPath), { recursive: true })
  await writeFile(assets.binaryPath, '已有文件')
  await writeFile(assets.pgPath, '已有归档')
  await expect(assets.prepare(true)).rejects.toThrow('校验失败')
  expect(await readFile(assets.binaryPath, 'utf8')).toBe('已有文件')
  expect(() => embeddedAssets(root, 'win32', 'x64')).toThrow('不支持')
  vi.stubEnv('VERLUMA_HATCHET_CACHE', 'relative')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  expect(() => devAssets()).toThrow('绝对路径')
})
