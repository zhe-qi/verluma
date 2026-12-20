import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { expect, it, onTestFinished, vi } from 'vitest'

import { acquireHatchetDirectory } from '../../../scripts/dev/hatchet-data.ts'
import { resetLiteDataDir } from '../../../scripts/dev/start.ts'

const execFileAsync = promisify(execFile)

vi.mock('node:fs/promises', { spy: true })

async function temporaryRoot() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'verluma-reset-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

const workspace = resolve(import.meta.dirname, '../../..')

it.each([parse(workspace).root, homedir(), workspace, dirname(workspace)])(
  '拒绝重置受保护的路径 %s',
  async (path) => {
    // 即使防护回归，也不允许测试删除真实目录。
    const remove = vi.mocked(rm).mockResolvedValue(undefined)
    try {
      await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: path })).rejects.toThrow('受保护')
      expect(remove).not.toHaveBeenCalled()
    } finally {
      remove.mockRestore()
    }
  },
)

it('非空目录缺少标记时保留全部数据，包括同名的 storage', async () => {
  const dir = await temporaryRoot()
  await mkdir(join(dir, 'storage'))
  await writeFile(join(dir, 'storage', 'data'), '保留')
  await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: dir })).rejects.toThrow('.verluma-dev-lite')
  expect(await readFile(join(dir, 'storage', 'data'), 'utf8')).toBe('保留')
})

it('拒绝数据目录、祖先、标记和受控子目录中的符号链接，校验失败时不做部分清理', async () => {
  const root = await temporaryRoot()
  const dir = join(root, 'lite')
  const link = join(root, 'link')
  const marker = join(dir, '.verluma-dev-lite')
  await mkdir(join(dir, 'pglite'), { recursive: true })
  await writeFile(join(root, 'file'), '')
  await symlink(dir, link, 'junction')
  await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: link })).rejects.toThrow('符号链接')
  await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: join(link, 'pglite') })).rejects.toThrow(
    '符号链接',
  )
  await symlink(join(root, 'file'), marker)
  await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: dir })).rejects.toThrow('.verluma-dev-lite')
  await rm(marker)
  await writeFile(marker, '')
  await symlink(root, join(dir, 'storage'), 'junction')
  await expect(resetLiteDataDir({ VERLUMA_DEV_LITE_DIR: dir })).rejects.toThrow('符号链接')
  expect(await readdir(dir)).toContain('pglite')
})

it('仅重置带标记目录中的 pglite、storage 和 hatchet，保留其他文件并允许再次重置', async () => {
  const dir = await temporaryRoot()
  const source = { VERLUMA_DEV_LITE_DIR: `${dir}/lite/..` }
  await resetLiteDataDir(source)
  await writeFile(join(dir, '.verluma-dev-lite'), '')
  await writeFile(join(dir, 'keep'), '保留')
  await Promise.all(
    ['pglite', 'storage', 'hatchet'].map(async (name) => {
      await mkdir(join(dir, name))
      await writeFile(join(dir, name, 'data'), '测试')
    }),
  )
  await expect(resetLiteDataDir(source)).rejects.toThrow('非目录')
  expect(await readFile(join(dir, 'pglite', 'data'), 'utf8')).toBe('测试')
  await rm(join(dir, 'hatchet', 'data'))
  await writeFile(join(dir, 'hatchet', '.verluma-hatchet'), '')
  await resetLiteDataDir(source)
  await resetLiteDataDir(source)
  expect((await readdir(dir)).sort()).toEqual(['.verluma-dev-lite', 'keep'])
})

it.each(['--reset', 'VERLUMA_DEV_LITE_RESET'])('生产环境阻止 %s，保留已有数据', async (flag) => {
  const cwd = await temporaryRoot()
  const dir = join(cwd, 'lite')
  await mkdir(join(dir, 'pglite'), { recursive: true })
  await writeFile(join(dir, '.verluma-dev-lite'), '')
  const data = join(dir, 'pglite', 'data')
  await writeFile(data, '保留')
  const args = [resolve(workspace, 'scripts/dev/start.ts'), 'lite', 'api']
  if (flag === '--reset') {
    args.push(flag)
  }
  const result = await execFileAsync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      VERLUMA_DEV_LITE_DIR: dir,
      VERLUMA_DEV_LITE_RESET: flag === '--reset' ? '0' : '1',
    },
  }).then(
    (out) => ({ code: 0, stderr: out.stderr }),
    (error: unknown) => {
      const failed = error as { code?: unknown; stderr?: unknown }
      return {
        code: typeof failed.code === 'number' ? failed.code : null,
        stderr: typeof failed.stderr === 'string' ? failed.stderr : '',
      }
    },
  )
  expect(await readFile(data, 'utf8')).toBe('保留')
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('NODE_ENV=production')
})

it('拒绝启动或重置未认领、已上锁、正在运行的工作流目录，损坏的版本文件阻止启动', async () => {
  const root = await temporaryRoot()
  const directory = join(root, 'hatchet')
  const source = { VERLUMA_DEV_LITE_DIR: root }
  await writeFile(join(root, '.verluma-dev-lite'), '')
  await mkdir(directory)
  const keep = join(directory, 'keep')
  await writeFile(keep, '保留')
  expect(() => acquireHatchetDirectory(directory)).toThrow('未标记')
  await expect(resetLiteDataDir(source)).rejects.toThrow('未标记')
  expect(await readFile(keep, 'utf8')).toBe('保留')
  await rm(keep)
  const release = acquireHatchetDirectory(directory)
  try {
    expect(() => acquireHatchetDirectory(directory)).toThrow('独占')
    await expect(resetLiteDataDir(source)).rejects.toThrow('独占')
  } finally {
    release()
  }
  const data = join(directory, 'data')
  await mkdir(data)
  expect(() => acquireHatchetDirectory(directory)).toThrow('版本')
  await writeFile(join(data, 'PG_VERSION'), '17')
  expect(() => acquireHatchetDirectory(directory)).toThrow('版本')
  await writeFile(join(data, 'PG_VERSION'), '18\n')
  acquireHatchetDirectory(directory)()
  await writeFile(join(data, 'postmaster.pid'), '1')
  expect(() => acquireHatchetDirectory(directory)).toThrow('仍在运行')
  await expect(resetLiteDataDir(source)).rejects.toThrow('仍在运行')
})
