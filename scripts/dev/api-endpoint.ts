import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

const directory = join(import.meta.dirname, '../../.cache/dev-api')
let verifiedRecord: string | undefined

/** 只公布已就绪的监听地址。原子替换让分开启动的 Vite 也能跟随后端重启。 */
export async function publishDevApi(origin: string) {
  await mkdir(directory, { recursive: true })
  const record = join(directory, `${Math.trunc(performance.timeOrigin)}-${process.pid}.url`)
  const temporary = `${record}.tmp`
  await writeFile(temporary, origin)
  await rename(temporary, record)
  // 每个进程只撤下自己的地址，热重启或同时启动的 API 不能互相删除记录。
  return () => rm(record, { force: true })
}

export async function resolveDevApi(
  fallback: string,
): Promise<{ origin: string; record?: string }> {
  const records = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  })
  for (const record of records.sort((a, b) => b.localeCompare(a))) {
    const match = /^\d+-(\d+)\.url$/.exec(record)
    if (!match) {
      continue
    }
    try {
      process.kill(Number(match[1]), 0)
      // 最新的活跃进程优先；读取时可能刚好遇到旧进程撤下记录。
      // eslint-disable-next-line no-await-in-loop
      const origin = await readFile(join(directory, record), 'utf8')
      if (verifiedRecord !== record) {
        // eslint-disable-next-line no-await-in-loop
        await verifyApi(origin)
        verifiedRecord = record
      }
      return { origin, record }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ESRCH')
      ) {
        continue
      }
      throw error
    }
  }

  // 独立启动或容器中的 API 不发布开发端口，先匿名确认服务再转发浏览器凭证。
  verifiedRecord = undefined
  await verifyApi(fallback)
  return { origin: fallback }
}

async function verifyApi(origin: string) {
  const response = await fetch(new URL('/api/auth/ok', origin), {
    redirect: 'error',
    signal: AbortSignal.timeout(1500),
  })
  const body: unknown = response.ok ? await response.json() : null
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) {
    throw new Error('管理台尚未连接到 Verluma API')
  }
}
