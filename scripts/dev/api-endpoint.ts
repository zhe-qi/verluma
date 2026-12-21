import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

const directory = join(import.meta.dirname, '../../.cache/dev-api')
const recordPattern = /^\d+-(\d+)(?:-([\da-f]{32}))?\.url$/
const DEV_API_CACHE_TTL_MS = 1000
const clientSession = process.env.VERLUMA_DEV_SESSION
let pending: ReturnType<typeof waitForDevApi> | undefined
let verifiedRecord: string | undefined
let cachedEndpoint: { origin: string; record?: string; expiresAt: number } | undefined
/** 只公布已就绪的监听地址。原子替换让分开启动的 Vite 也能跟随后端重启。 */
export async function publishDevApi(origin: string, session?: string) {
  await mkdir(directory, { recursive: true })
  const suffix = session ? `-${session}` : ''
  const record = join(
    directory,
    `${Math.trunc(performance.timeOrigin)}-${process.pid}${suffix}.url`,
  )
  const temporary = `${record}.tmp`
  await writeFile(temporary, origin)
  await rename(temporary, record)
  // 每个进程只撤下自己的地址，热重启或同时启动的 API 不能互相删除记录。
  return () => rm(record, { force: true })
}

export async function resolveDevApi(
  fallback: string,
): Promise<{ origin: string; record?: string }> {
  const now = performance.now()
  if (cachedEndpoint && now < cachedEndpoint.expiresAt) {
    return { origin: cachedEndpoint.origin, record: cachedEndpoint.record }
  }

  // 联合启动时，首批请求共享就绪探针，绝不回退到其他会话或默认端口。
  let endpoint = await findDevApi(clientSession)
  if (clientSession && (!endpoint || verifiedRecord !== endpoint.record)) {
    pending ??= waitForDevApi(clientSession, AbortSignal.timeout(600_000))
      .then(async (ready) => {
        await verifyApi(ready.origin)
        verifiedRecord = ready.record
        return ready
      })
      .finally(() => {
        pending = undefined
      })
    endpoint = await pending
  }
  if (endpoint) {
    cachedEndpoint = { ...endpoint, expiresAt: performance.now() + DEV_API_CACHE_TTL_MS }
    return endpoint
  }

  // 独立启动或容器中的 API 不发布开发端口，先匿名确认服务再转发浏览器凭证。
  verifiedRecord = undefined
  cachedEndpoint = undefined
  await verifyApi(fallback)
  cachedEndpoint = { origin: fallback, expiresAt: now + DEV_API_CACHE_TTL_MS }
  return { origin: fallback }
}

export async function findDevApi(session?: string) {
  const records = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  })
  for (const record of records.sort((a, b) => b.localeCompare(a))) {
    const match = recordPattern.exec(record)
    if (!match || (session !== undefined && match[2] !== session)) {
      continue
    }
    try {
      process.kill(Number(match[1]), 0)
      // 最新的活跃进程优先；读取时可能刚好遇到旧进程撤下记录。
      // eslint-disable-next-line no-await-in-loop
      const origin = await readFile(join(directory, record), 'utf8')
      if (session === undefined && verifiedRecord !== record) {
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

  return undefined
}

export async function waitForDevApi(session: string, signal: AbortSignal) {
  // 只等待本次启动的 API，避免端口冲突时误连已有实例。
  for (;;) {
    signal.throwIfAborted()
    // eslint-disable-next-line no-await-in-loop
    const endpoint = await findDevApi(session)
    if (endpoint) {
      // eslint-disable-next-line no-await-in-loop
      const ready = await fetch(new URL('/readyz', endpoint.origin), {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      })
        .then(async (response) => {
          await response.body?.cancel()
          return response.ok
        })
        // oxlint-disable-next-line verluma/no-empty-catch -- 启动和热重启期间探针可能短暂断开，下一轮重试。
        .catch(() => false)
      if (ready) {
        signal.throwIfAborted()
        return endpoint
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await delay(250, undefined, { signal })
  }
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
