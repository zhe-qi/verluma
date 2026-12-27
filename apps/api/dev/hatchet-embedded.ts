import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import process from 'node:process'

import { Hatchet } from '@hatchet-dev/typescript-sdk'
import { Effect, Layer } from 'effect'
import { z } from 'zod'

import { adaptHatchetClient, HatchetService } from '../src/infra/hatchet.layer.ts'
import { resolveWorkspacePath } from '../src/shared/workspace-path.ts'
import { devAssets, embeddedVersion } from './hatchet-assets.ts'
import type { EngineReady } from './hatchet-engine.ts'

export function selectDevHatchet(env: NodeJS.ProcessEnv) {
  if (env.NODE_ENV === 'development' && env.HATCHET_PROVIDER === 'stub') {
    throw new Error('普通开发请使用 embedded 或 real，无需工作流时请运行 pnpm dev:lite')
  }
  if (env.NODE_ENV === 'development' && !env.HATCHET_PROVIDER) {
    env.HATCHET_PROVIDER = 'embedded'
  }
  if (env.HATCHET_PROVIDER === 'embedded') {
    if (env.NODE_ENV !== 'development' || (env.APP_ROLE && env.APP_ROLE !== 'all')) {
      throw new Error(
        'Hatchet Embedded 仅支持单进程开发模式 APP_ROLE=all，拆分请使用 pnpm run setup --workflows',
      )
    }
    // gRPC 会读取小写的 https_proxy，保持原有例外并避免把回环服务发给外部代理。
    env.no_grpc_proxy = [env.no_grpc_proxy || env.no_proxy, 'localhost', '127.0.0.1']
      .filter(Boolean)
      .join(',')
    env.HATCHET_CLIENT_TOKEN = ''
    env.HATCHET_DASHBOARD_URL = ''
  }
}

const handshake = z.object({
  token: z.string().min(1),
  grpcAddress: z.string().regex(/^127\.0\.0\.1:\d+$/),
  apiUrl: z.string().regex(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/),
}) satisfies z.ZodType<EngineReady>

function launchEngine(directory: string) {
  const assets = devAssets()
  const child = fork(resolveWorkspacePath('apps/api/dev/hatchet-engine.ts'), [resolve(directory)], {
    detached: true,
    execArgv: [],
    env: {
      NODE_ENV: 'development',
      HOME: assets.home,
      VERLUMA_HATCHET_CACHE: process.env.VERLUMA_HATCHET_CACHE,
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      // SDK 的 REST 服务也监听非环回网卡。仅保留带令牌的 SDK 访问。
      ADMIN_PASSWORD: 'Dev1' + randomBytes(24).toString('hex'),
      SERVER_ALLOW_SIGNUP: 'false',
      SERVER_AUTH_BASIC_AUTH_ENABLED: 'false',
      SERVER_ANALYTICS_POSTHOG_ENABLED: 'false',
      SERVER_ANALYTICS_AGGREGATE_ENABLED: 'false',
    },
  })
  const exited = once(child, 'exit')
  const ready = Promise.race([
    once(child, 'message').then(([message]) => handshake.parse(message)),
    exited.then(() => {
      throw new Error('Hatchet Embedded 在启动期间退出')
    }),
  ])
  return { child, ready, exited, disconnected: once(child, 'disconnect') }
}

export function embeddedHatchetLayer(directory: string) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const assets = devAssets()
      yield* Effect.tryPromise({
        try: () => assets.prepare(process.env.VERLUMA_HATCHET_OFFLINE === '1'),
        catch: (cause) =>
          new Error('Hatchet Embedded 预置失败，请检查网络、curl、unzip 和缓存完整性', { cause }),
      })
      const { ready, exited, disconnected } = yield* Effect.acquireRelease(
        Effect.try(() => launchEngine(directory)),
        ({ child, exited: stopped }) =>
          Effect.promise(async () => {
            if (child.connected) {
              child.disconnect()
            }
            await stopped
          }),
      )
      const { token, grpcAddress, apiUrl } = yield* Effect.tryPromise(() => ready)
      yield* Effect.forkScoped(
        Effect.promise(() => Promise.race([exited, disconnected])).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.stderr.write('Hatchet Embedded 意外退出，正在关闭开发服务\n')
              process.exitCode = 1
              process.emit('SIGTERM', 'SIGTERM')
            }),
          ),
        ),
        { startImmediately: true },
      )
      process.stdout.write(`[Hatchet] Embedded ${embeddedVersion} 已启动\n`)
      return HatchetService.layerLive({
        token,
        createClient: () =>
          adaptHatchetClient(
            Hatchet.init(
              {
                token,
                host_port: grpcAddress,
                api_url: apiUrl,
                tls_config: { tls_strategy: 'none' },
              },
              undefined,
              { proxy: false },
            ),
          ),
      })
    }),
  )
}
