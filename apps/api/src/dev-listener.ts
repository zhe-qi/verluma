import { once } from 'node:events'
import { type Server } from 'node:http'
import process from 'node:process'

export async function closeDevListeners(...servers: Server[]) {
  await Promise.all(
    servers.filter((server) => server.listening).map((server) => server[Symbol.asyncDispose]()),
  )
}

export async function listenDevApi(
  server: Server,
  loopback: Server,
  host: string,
  preferredPort: number,
) {
  // 必须逐个实际绑定，选中的监听器一直持有到停机，避免探测与启动之间被抢占。
  /* eslint-disable no-await-in-loop */
  for (let port = preferredPort; port <= 65_535; port++) {
    try {
      server.listen(port, host)
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') {
        throw new Error('无法读取开发 API 的 TCP 监听地址')
      }
      const ip =
        address.address === '0.0.0.0'
          ? '127.0.0.1'
          : address.address === '::'
            ? '::1'
            : address.address
      const origin = `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`
      // Windows 和 macOS 允许通配监听与具体回环监听共用端口。持续占有代理实际拨号的地址，
      // 既能发现已存在的冲突，也能阻止后启动的服务接走管理台请求。
      if (
        (process.platform === 'win32' || process.platform === 'darwin') &&
        ip !== address.address
      ) {
        loopback.listen(port, ip)
        await once(loopback, 'listening')
      }
      return { port, origin }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) {
        throw error
      }
      await closeDevListeners(server)
    }
  }
  /* eslint-enable no-await-in-loop */
  throw new Error(`从 ${preferredPort} 到 65535 没有可用的 API 端口`)
}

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
