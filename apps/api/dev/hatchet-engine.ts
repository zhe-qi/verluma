/** 独立的 SDK 宿主。只接受开发入口通过 IPC 发起的请求。 */
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

import { startEmbeddedSidecar, type EmbeddedSidecar } from '@hatchet-dev/typescript-sdk/v1/embedded'

import { acquireHatchetDirectory } from '../../../scripts/dev/hatchet-data.ts'
import { devAssets, embeddedVersion } from './hatchet-assets.ts'

export type EngineReady = Pick<EmbeddedSidecar, 'token' | 'grpcAddress' | 'apiUrl'>

const directory = process.argv[2]
if (!directory || !process.send || process.env.NODE_ENV !== 'development') {
  throw new Error('请通过 Verluma 开发入口启动 Hatchet Embedded')
}

if (process.getuid?.() === 0) {
  throw new Error('Hatchet Embedded 内置 PostgreSQL 不能以 root 运行，请改用普通用户')
}
const release = acquireHatchetDirectory(directory)
const stop = new AbortController()
process.once('disconnect', () => stop.abort())
process.once('SIGTERM', () => stop.abort())
process.once('SIGINT', () => stop.abort())

// SDK 会 unref 引擎及其 stdin。保留事件循环直至 PG 停机，避免热重启争抢数据目录。
const keepAlive = setInterval(() => {}, 30_000)
let engine: EmbeddedSidecar | undefined
try {
  const assets = devAssets()
  engine = await startEmbeddedSidecar({
    version: embeddedVersion,
    checksum: assets.checksum,
    binaryPath: assets.binaryPath,
    postgresDataDir: directory,
    logLevel: 'error',
  })
  if (!stop.signal.aborted) {
    const { token, grpcAddress, apiUrl } = engine
    process.send({ token, grpcAddress, apiUrl } satisfies EngineReady, (error) => {
      if (error) {
        stop.abort()
      }
    })
  }
  let failures = 0
  while (!stop.signal.aborted) {
    // 保持对引擎的独立监控，避免 SDK 的 gRPC 长重试窗口让 UI 误报就绪。
    // oxlint-disable-next-line no-await-in-loop
    await sleep(3_000, undefined, { signal: stop.signal })
    // oxlint-disable-next-line no-await-in-loop
    const healthy = await fetch(new URL('/api/ready', engine.apiUrl), {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2_000)]),
    }).then(
      async (response) => {
        await response.body?.cancel()
        return response.ok
      },
      () => false,
    )
    failures = healthy ? 0 : failures + 1
    if (failures >= 3) {
      throw new Error('Hatchet Embedded 连续三次健康检查失败')
    }
  }
} catch (cause) {
  if (!stop.signal.aborted) {
    if (process.connected) {
      process.disconnect()
    }
    throw cause
  }
} finally {
  try {
    if (engine) {
      // SDK 的正常关闭上限为 30 秒。若进程已因信号退出，SDK 可能错过 exit 事件。
      await Promise.race([
        engine.stop(),
        sleep(35_000, undefined, { ref: false }).then(() => {
          throw new Error('Hatchet Embedded 退出超时，请核查内置 PostgreSQL 进程')
        }),
      ])
    }
  } finally {
    clearInterval(keepAlive)
    release()
    if (process.connected) {
      process.disconnect()
    }
  }
}
