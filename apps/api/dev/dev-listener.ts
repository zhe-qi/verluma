import { once } from 'node:events'
import { type Server } from 'node:http'
import process from 'node:process'

import { Data, Effect, Predicate } from 'effect'

const MAX_PORT = 65_535

export interface DevEndpoint {
  readonly port: number
  readonly origin: string
}

export class PortInUseError extends Data.TaggedError('PortInUseError')<{
  readonly port: number
  readonly cause: unknown
}> {}

export class DevListenerError extends Data.TaggedError('DevListenerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

const isAddrInUse = (error: unknown): boolean =>
  Predicate.isError(error) && 'code' in error && error.code === 'EADDRINUSE'

const resolveLoopbackIp = (address: string) =>
  address === '0.0.0.0' ? '127.0.0.1' : address === '::' ? '::1' : address

export const closeDevListeners = Effect.fnUntraced(function* (...servers: ReadonlyArray<Server>) {
  yield* Effect.forEach(
    servers.filter((server) => server.listening),
    (server) =>
      Effect.tryPromise({ try: () => server[Symbol.asyncDispose](), catch: () => undefined }).pipe(
        Effect.ignore,
      ),
    { concurrency: 2, discard: true },
  )
})

const listenServer = Effect.fnUntraced(function* (server: Server, port: number, host: string) {
  yield* Effect.tryPromise({
    try: () => {
      server.listen(port, host)
      return once(server, 'listening')
    },
    catch: (cause) =>
      isAddrInUse(cause)
        ? new PortInUseError({ port, cause })
        : new DevListenerError({
            message: `开发 API 监听端口 ${port} 失败`,
            cause,
          }),
  })
})

const bindPort = (server: Server, loopback: Server, host: string, port: number) =>
  Effect.gen(function* () {
    yield* listenServer(server, port, host)
    const address = server.address()
    if (!address || typeof address === 'string') {
      return yield* new DevListenerError({ message: '无法读取开发 API 的 TCP 监听地址' })
    }
    const ip = resolveLoopbackIp(address.address)
    const origin = `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`
    // Windows 和 macOS 允许通配监听与具体回环监听共用端口。持续占有代理实际拨号的地址，
    // 既能发现已存在的冲突，也能阻止后启动的服务接走管理台请求。
    if ((process.platform === 'win32' || process.platform === 'darwin') && ip !== address.address) {
      yield* listenServer(loopback, port, ip)
    }
    return { port, origin } satisfies DevEndpoint
  }).pipe(Effect.onError(() => closeDevListeners(server).pipe(Effect.ignore)))

export const listenDevApi = Effect.fn('listenDevApi')(function* (
  server: Server,
  loopback: Server,
  host: string,
  preferredPort: number,
) {
  // 必须逐个实际绑定，选中的监听器一直持有到停机，避免探测与启动之间被抢占。
  const tryFrom = (port: number): Effect.Effect<DevEndpoint, DevListenerError> =>
    port > MAX_PORT
      ? Effect.fail(
          new DevListenerError({
            message: `从 ${preferredPort} 到 ${MAX_PORT} 没有可用的 API 端口`,
          }),
        )
      : bindPort(server, loopback, host, port).pipe(
          Effect.catchTag('PortInUseError', () => tryFrom(port + 1)),
        )

  return yield* Effect.acquireRelease(tryFrom(preferredPort), () =>
    closeDevListeners(server, loopback).pipe(Effect.ignore),
  )
})

/** 仅调整直接指向原本地监听端口的 HTTP 地址，保留独立反代域名及 HTTPS 回调配置。 */
export function localDevUrl(value: string, preferredPort: number, port: number, host: string) {
  const url = new URL(value)
  const directHost = ['localhost', '127.0.0.1', '[::1]', host, `[${host}]`].includes(url.hostname)
  if (url.protocol === 'http:' && directHost && Number(url.port || 80) === preferredPort) {
    url.port = String(port)
    return url.pathname === '/' && !url.search && !url.hash && !value.endsWith('/')
      ? url.origin
      : url.href
  }
  return value
}
