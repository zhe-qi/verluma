import { rejects } from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'

import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect } from 'vitest'

import { closeDevListeners, listenDevApi, localDevUrl } from './dev-listener.ts'

it.effect('跳过已占用的回环端口，并用选中的监听器接收后续请求', () =>
  Effect.gen(function* () {
    const occupied = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const server = createServer((_req, res) => res.writeHead(401).end())
        server.listen(0, '127.0.0.1')
        yield* Effect.promise(() => once(server, 'listening'))
        return server
      }),
      (server) => closeDevListeners(server).pipe(Effect.ignore),
    )
    const address = occupied.address()
    if (!address || typeof address === 'string') {
      throw new Error('测试需要 TCP 监听地址')
    }

    const api = createServer((_req, res) => res.end('ready'))
    const loopback = createServer((_req, res) => res.end('ready'))
    const endpoint = yield* listenDevApi(api, loopback, '0.0.0.0', address.port)
    assert.isAbove(endpoint.port, address.port)
    const original = yield* Effect.promise(() => fetch(`http://127.0.0.1:${address.port}`))
    assert.strictEqual(original.status, 401)
    assert.strictEqual(
      yield* Effect.promise(async () => (await fetch(endpoint.origin)).text()),
      'ready',
    )

    const late = yield* Effect.acquireRelease(
      Effect.sync(() => createTcpServer()),
      (server) =>
        Effect.tryPromise({
          try: () => server[Symbol.asyncDispose](),
          catch: () => undefined,
        }).pipe(Effect.ignore),
    )
    late.listen(endpoint.port, '127.0.0.1')
    yield* Effect.promise(() => rejects(once(late, 'listening'), { code: 'EADDRINUSE' }))
  }),
)

it('换端口只调整直接访问开发 API 的 HTTP 地址', () => {
  const move = (url: string) => localDevUrl(url, 3000, 3002, '0.0.0.0')
  expect(move('http://localhost:3000')).toBe('http://localhost:3002')
  expect(move('http://127.0.0.1:3000/api/auth')).toBe('http://127.0.0.1:3002/api/auth')
  for (const url of [
    'https://localhost:3000',
    'http://localhost:8080',
    'http://example.com:3000',
  ]) {
    expect(move(url)).toBe(url)
  }
})
