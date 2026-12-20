import { createHash } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import process from 'node:process'

import { assert, describe, it } from '@effect/vitest'
import { Cause, Context, Effect, Exit, Layer } from 'effect'

import { isAppErrorLike } from '#shared/errors'
import { redisLayerStub } from '#testing/stubs/index'

import { CaptchaService, type CapChallenge, type CaptchaServiceShape } from './captcha.layer.ts'
import { postgresStateLayer } from './postgres-state.ts'
import { RedisService } from './redis.layer.ts'

/** 低难度挑战参数：单块、短盐、1 位目标前缀，保证测试内可即时求解 */
const CAPTCHA_TEST_OPTIONS = {
  count: 1,
  size: 8,
  difficulty: 1,
} as const

/** 与官方 `@cap.js/server` 完全一致的 FNV-1a + xorshift32 PRNG（测试侧独立求解） */
function capPrng(seed: string, length: number): string {
  let state = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i)
    state += (state << 1) + (state << 4) + (state << 7) + (state << 8) + (state << 24)
  }
  state >>>= 0
  let result = ''
  while (result.length < length) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    result += state.toString(16).padStart(8, '0')
  }
  return result.slice(0, length)
}

/** 把 Cap.js 挑战真实求解为 nonce 列表（并发重放测试必须携带合法解，才能观察是否双放行） */
function solveCapChallenge(challenge: CapChallenge): number[] {
  const solutions: number[] = []
  for (let index = 1; index <= challenge.challenge.c; index += 1) {
    const salt = capPrng(`${challenge.token}${index}`, challenge.challenge.s)
    const target = capPrng(`${challenge.token}${index}d`, challenge.challenge.d)
    let nonce = 0
    while (!createHash('sha256').update(`${salt}${nonce}`).digest('hex').startsWith(target)) {
      nonce += 1
    }
    solutions.push(nonce)
  }
  return solutions
}

/**
 * 核心回归：同一挑战并发兑换、同一验证 token 并发核销都必须恰好 1 次成功。
 * 仅当底层「读取后删除」为原子操作时才能通过，拆分为 get + del 会双放行。
 */
function runConcurrentReplayScenario(captcha: CaptchaServiceShape) {
  return Effect.gen(function* () {
    const challenge = yield* captcha.createChallenge('login')
    if (challenge.provider !== 'cap') {
      throw new Error('期望 Cap.js 生产态签发官方挑战')
    }
    const solutions = solveCapChallenge(challenge)

    const redeemResults = yield* Effect.all(
      [
        captcha.redeemChallenge({ token: challenge.token, solutions }),
        captcha.redeemChallenge({ token: challenge.token, solutions }),
      ],
      { concurrency: 2 },
    )
    assert.strictEqual(
      redeemResults.filter((result) => result.success).length,
      1,
      '同一挑战并发兑换必须仅一次成功',
    )
    const redeemed = redeemResults.find((result) => result.success)
    if (redeemed === undefined || redeemed.token === undefined) {
      throw new Error('期望并发兑换恰好一次成功并返回验证 token')
    }

    const verifyExits = yield* Effect.all(
      [
        Effect.exit(captcha.verifyToken({ scene: 'login', token: redeemed.token })),
        Effect.exit(captcha.verifyToken({ scene: 'login', token: redeemed.token })),
      ],
      { concurrency: 2 },
    )
    assert.strictEqual(
      verifyExits.filter(Exit.isSuccess).length,
      1,
      '同一验证 token 并发核销必须仅一次成功',
    )

    let replayError: unknown
    for (const exit of verifyExits) {
      if (Exit.isFailure(exit)) {
        replayError = Cause.squash(exit.cause)
      }
    }
    if (!isAppErrorLike(replayError)) {
      throw new Error('期望并发核销失败方返回 AppError')
    }
    assert.strictEqual(replayError.code, 'BAD_REQUEST')
  })
}

function encodeRespBulkString(value: string): string {
  return `$${Buffer.byteLength(value, 'utf8')}\r\n${value}\r\n`
}

/** 从 RESP 请求缓冲中解析完整的命令数组（ioredis 会合并写入多条命令） */
function drainRespCommands(buffer: string): {
  readonly commands: string[][]
  readonly rest: string
} {
  const commands: string[][] = []
  let offset = 0

  while (offset < buffer.length) {
    if (buffer[offset] !== '*') {
      const lineEnd = buffer.indexOf('\r\n', offset)
      if (lineEnd === -1) {
        break
      }
      const line = buffer.slice(offset, lineEnd).trim()
      if (line.length > 0) {
        commands.push(line.split(/\s+/))
      }
      offset = lineEnd + 2
      continue
    }

    const headerEnd = buffer.indexOf('\r\n', offset)
    if (headerEnd === -1) {
      break
    }
    const argCount = Number.parseInt(buffer.slice(offset + 1, headerEnd), 10)
    if (!Number.isFinite(argCount) || argCount < 0) {
      break
    }

    let cursor = headerEnd + 2
    const args: string[] = []
    let incomplete = false

    for (let i = 0; i < argCount; i += 1) {
      if (cursor >= buffer.length || buffer[cursor] !== '$') {
        incomplete = true
        break
      }
      const lenEnd = buffer.indexOf('\r\n', cursor)
      if (lenEnd === -1) {
        incomplete = true
        break
      }
      const byteLen = Number.parseInt(buffer.slice(cursor + 1, lenEnd), 10)
      const bodyStart = lenEnd + 2
      const bodyEnd = bodyStart + byteLen
      if (bodyEnd + 2 > buffer.length) {
        incomplete = true
        break
      }
      args.push(buffer.slice(bodyStart, bodyEnd))
      cursor = bodyEnd + 2
    }

    if (incomplete) {
      break
    }

    commands.push(args)
    offset = cursor
  }

  return { commands, rest: buffer.slice(offset) }
}

interface FakeCapRedisServer {
  readonly port: number
  readonly getCommandLog: () => readonly string[][]
  readonly close: () => Promise<void>
}

/**
 * 最小 RESP 桩：仅实现挑战/token 所需的 GET / GETDEL / SET / DEL，
 * 并记录全部命令用于断言「单条 SET PXAT」与「GETDEL 原子读取」，旧的两步 SET + PEXPIREAT 会被抓出。
 */
async function createFakeCapRedisServer(): Promise<FakeCapRedisServer> {
  const store = new Map<string, string>()
  const commandLog: string[][] = []
  const sockets = new Set<Socket>()

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))

    let recvBuffer = ''
    socket.on('data', (chunk) => {
      recvBuffer += chunk.toString('utf8')
      const { commands, rest } = drainRespCommands(recvBuffer)
      recvBuffer = rest

      for (const args of commands) {
        commandLog.push(args)
        const command = (args[0] ?? '').toUpperCase()

        if (command === 'HELLO') {
          socket.write('-ERR unknown command HELLO\r\n')
        } else if (command === 'PING') {
          socket.write('+PONG\r\n')
        } else if (command === 'INFO') {
          socket.write(encodeRespBulkString('loading:0\r\n'))
        } else if (command === 'SET') {
          const key = args[1]
          const value = args[2]
          if (key !== undefined && value !== undefined) {
            store.set(key, value)
          }
          socket.write('+OK\r\n')
        } else if (command === 'GET') {
          const value = store.get(args[1] ?? '')
          socket.write(value === undefined ? '$-1\r\n' : encodeRespBulkString(value))
        } else if (command === 'GETDEL') {
          const key = args[1] ?? ''
          const value = store.get(key)
          store.delete(key)
          socket.write(value === undefined ? '$-1\r\n' : encodeRespBulkString(value))
        } else if (command === 'DEL') {
          let removed = 0
          for (const key of args.slice(1)) {
            if (store.delete(key)) {
              removed += 1
            }
          }
          socket.write(`:${removed}\r\n`)
        } else if (command === 'QUIT') {
          socket.write('+OK\r\n')
          socket.end()
        } else {
          socket.write('+OK\r\n')
        }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('Fake RESP server 未返回监听地址')
  }

  return {
    port: address.port,
    getCommandLog: () => commandLog,
    close: async () => {
      for (const socket of Array.from(sockets)) {
        socket.destroy()
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

describe('infra/captcha.layer（一次性票据原子核销与并发重放拦截）', () => {
  it.effect('Cap.js 不抢占 SIGTERM/SIGINT，Scope 释放后清除自身进程监听', () =>
    Effect.gen(function* () {
      const events = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGQUIT'] as const
      const original = new Map(events.map((event) => [event, process.listeners(event)] as const))
      const originalQuitCount = process.listeners('SIGQUIT').length

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            CaptchaService.layerCap(CAPTCHA_TEST_OPTIONS).pipe(Layer.provide(redisLayerStub())),
          )
          for (const event of ['SIGINT', 'SIGTERM'] as const) {
            assert.deepStrictEqual(process.listeners(event), original.get(event))
          }
          assert.strictEqual(process.listeners('SIGQUIT').length, originalQuitCount + 1)
        }),
      )

      events.forEach((event) => {
        assert.deepStrictEqual(process.listeners(event), original.get(event))
      })
    }),
  )

  it.effect('内存后端：同一挑战/同一验证 token 并发重放仅各 1 次成功', () =>
    Effect.gen(function* () {
      const captcha = yield* CaptchaService
      yield* runConcurrentReplayScenario(captcha)
    }).pipe(
      Effect.provide(
        CaptchaService.layerCap(CAPTCHA_TEST_OPTIONS).pipe(Layer.provide(redisLayerStub())),
      ),
    ),
  )

  it.effect('Redis 后端：SET 单条 PXAT 写入，GETDEL 原子核销并发重放仅各 1 次成功', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fakeRedis = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createFakeCapRedisServer(),
            catch: (cause) => (cause instanceof Error ? cause : new Error('启动测试 Redis 桩失败')),
          }),
          (server) => Effect.tryPromise(() => server.close()).pipe(Effect.ignore),
        )

        const captchaLayer = CaptchaService.layerCap(CAPTCHA_TEST_OPTIONS).pipe(
          Layer.provide(RedisService.layerLive(`redis://127.0.0.1:${fakeRedis.port}`)),
        )
        const context = yield* Layer.build(captchaLayer)
        const captcha = Context.get(context, CaptchaService)

        yield* runConcurrentReplayScenario(captcha)

        const commandLog = fakeRedis.getCommandLog()
        const setCommands = commandLog.filter((command) => command[0]?.toUpperCase() === 'SET')
        // 挑战与验证 token 各写入一次，均必须携带绝对过期时间（PXAT）而非无 TTL 或两步 PEXPIREAT
        assert.isAtLeast(setCommands.length, 2, '期望挑战与 token 均通过 SET 写入')
        for (const command of setCommands) {
          assert.strictEqual(command[3]?.toUpperCase(), 'PXAT', 'SET 必须使用单条 PXAT 过期参数')
        }
        assert.strictEqual(
          commandLog.filter((command) => command[0]?.toUpperCase() === 'PEXPIREAT').length,
          0,
          '禁止再使用 SET + PEXPIREAT 两步非原子写法',
        )
        // 2 次挑战兑换 + 2 次 token 核销，每次都必须真正落到 GETDEL（而非 GET + DEL）
        assert.isAtLeast(
          commandLog.filter((command) => command[0]?.toUpperCase() === 'GETDEL').length,
          4,
          '挑战与 token 都必须走 GETDEL 原子读取',
        )
      }),
    ),
  )
})

const pgUrl = process.env.VERLUMA_TEST_POSTGRES_URL
it.live.skipIf(!pgUrl)('PostgreSQL 跨请求并发核销挑战和验证票据', () =>
  Effect.gen(function* () {
    yield* runConcurrentReplayScenario(yield* CaptchaService)
  }).pipe(
    Effect.provide(
      CaptchaService.layerCap(CAPTCHA_TEST_OPTIONS).pipe(Layer.provide(postgresStateLayer(pgUrl!))),
    ),
  ),
)
