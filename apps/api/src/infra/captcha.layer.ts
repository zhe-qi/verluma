import process from 'node:process'

import Cap from '@cap.js/server'
import { Context, Effect, Layer } from 'effect'

import { appError, type AppError } from '#shared/errors'

import { RedisService, type RedisServiceShape } from './redis.layer.ts'

/** 官方 Cap.js 挑战配置（`c` 子挑战数量、`s` 盐长度、`d` 目标前缀长度） */
interface CaptchaChallengePayload {
  readonly c: number
  readonly s: number
  readonly d: number
}

interface CapChallengeData {
  readonly challenge: CaptchaChallengePayload
  readonly expires: number
}

/** Cap.js 原始挑战响应（直接透传给 `@cap.js/widget` 标准端点） */
export interface CapChallenge {
  readonly provider: 'cap'
  readonly challenge: CaptchaChallengePayload
  readonly token: string
  readonly expires: number
}

/** 本地开发态受控桩挑战（前端据此直接放行，不触发 PoW 求解） */
interface StubChallenge {
  readonly provider: 'stub'
  readonly challenge: CaptchaChallengePayload
  readonly token: 'stub-challenge'
  readonly expires: 0
}

type CaptchaChallenge = CapChallenge | StubChallenge

/** 兑换结果原样透传给 widget（失败也保持 200 + `success:false`，由前端展示错误） */
interface CaptchaRedeemResult {
  readonly success: boolean
  readonly token?: string
  readonly expires?: number
  readonly message?: string
}

export interface CaptchaServiceShape {
  readonly provider: 'cap' | 'stub'
  /** 签发一次性 PoW 挑战；`scene` 仅用于业务侧标记，Cap.js 本身无场景概念 */
  readonly createChallenge: (scene?: string) => Effect.Effect<CaptchaChallenge, AppError>
  /** 用客户端求解出的 nonce 兑换一次性验证 token（挑战随之删除，防重放） */
  readonly redeemChallenge: (params: {
    readonly token: string
    readonly solutions: readonly number[]
  }) => Effect.Effect<CaptchaRedeemResult, AppError>
  /** 一次性核销验证 token（`keepToken: false`），二次重放直接失败 */
  readonly verifyToken: (params: {
    readonly scene: string
    readonly token: string
  }) => Effect.Effect<void, AppError>
}

export interface CaptchaLayerOptions {
  readonly count?: number
  readonly size?: number
  readonly difficulty?: number
}

const DEFAULT_CHALLENGE_COUNT = 8
const DEFAULT_CHALLENGE_SIZE = 32
const DEFAULT_CHALLENGE_DIFFICULTY = 4
const MAX_CHALLENGE_COUNT = 64
// 官方 `@cap.js/wasm` 的 solve_pow 只算单块 SHA-256（salt + nonce < 56 字节），
// 盐长度上限 40 个十六进制字符，留足 nonce 位数冗余。
const MAX_CHALLENGE_SIZE = 40
const MAX_CHALLENGE_DIFFICULTY = 8

const CHALLENGE_KEY_PREFIX = 'captcha:cap:challenge:'
const TOKEN_KEY_PREFIX = 'captcha:cap:token:'

/** 与 `@cap.js/server` storage hooks 对齐的底层异步键值端口（拒绝任何 Effect 桥接） */
interface CapStorageBacking {
  readonly get: (key: string) => Promise<string | null>
  /**
   * Why: `@cap.js/server` 的挑战兑换与 token 核销都隐含「读取后立刻删除」语义，
   * 拆成 `get` + `del` 时并发请求会在两次 await 之间同时读到同一键值并全部放行；
   * 一次性票据的读取必须由底层后端原子完成，才能封堵重放窗口。
   */
  readonly getDel: (key: string) => Promise<string | null>
  readonly set: (key: string, value: string, expiresAtMs: number) => Promise<void>
  readonly del: (key: string) => Promise<void>
}

/** Redis 后端：挑战与 token 均带绝对过期时间（`PXAT`），绝不写盘 `.data/tokensList.json` */
function createRedisCapBacking(
  client: NonNullable<RedisServiceShape['rawClient']>,
): CapStorageBacking {
  return {
    get: (key) => client.get(key),
    // `GETDEL` 自 Redis 6.2 起提供，与服务端 `DEL` 原子合并，杜绝并发读取同一一次性票据
    getDel: (key) => client.getdel(key),
    // Why: 单条 `SET ... PXAT` 原子写入值与绝对过期时间，避免两步 `SET` + `PEXPIREAT`
    // 之间出现无 TTL 的永久挑战；`PXAT` 若已早于当前时间，Redis 会立即删除该键，不会残留脏数据。
    set: async (key, value, expiresAtMs) => {
      await client.set(key, value, 'PXAT', expiresAtMs)
    },
    del: async (key) => {
      await client.del(key)
    },
  }
}

/** 内存后端：仅用于 `RedisService.layerStub()` 单测，过期判定交给 Cap.js 自身读取的 `expires` */
function createMemoryCapBacking(): CapStorageBacking {
  const store = new Map<string, string>()
  return {
    get: async (key) => store.get(key) ?? null,
    // Why: async 函数体在首个 await 之前同步执行，`get` 与 `delete` 落在同一事件循环微任务内，
    // 并发请求无法插入其间重复读取同一键值；过期仍交由 Cap.js 依据 `expires` 判定，无需系统时钟。
    getDel: async (key) => {
      const value = store.get(key) ?? null
      store.delete(key)
      return value
    },
    set: async (key, value) => {
      store.set(key, value)
    },
    del: async (key) => {
      store.delete(key)
    },
  }
}

/** 纯工厂：把底层键值端口桥接成 Cap.js 的 `challenges` / `tokens` storage hooks（可顶层复用，规避 lint 拦截） */
function createCapStorage(backing: CapStorageBacking) {
  return {
    challenges: {
      store: async (token: string, data: CapChallengeData): Promise<void> => {
        await backing.set(CHALLENGE_KEY_PREFIX + token, JSON.stringify(data), data.expires)
      },
      read: async (token: string): Promise<CapChallengeData | null> => {
        // Why: `redeemChallenge` 总是 read 后紧跟 delete（即使 solutions 非法也会销毁挑战），
        // 收敛为原子 getDel 后语义不变，同时避免并发兑换在 read/delete 窗口内双放行。
        const raw = await backing.getDel(CHALLENGE_KEY_PREFIX + token)
        return raw === null ? null : (JSON.parse(raw) as CapChallengeData)
      },
      delete: async (token: string): Promise<void> => {
        // 上方 read 已原子删除；此处的 delete 是幂等空操作，保留钩子以维持 Cap.js 存储接口完整
        await backing.del(CHALLENGE_KEY_PREFIX + token)
      },
      deleteExpired: async (): Promise<void> => {
        // Redis 以 TTL 自动过期；内存后端由 Cap.js 读取 `expires` 判定，无需额外扫描
      },
    },
    tokens: {
      store: async (tokenKey: string, expires: number): Promise<void> => {
        await backing.set(TOKEN_KEY_PREFIX + tokenKey, String(expires), expires)
      },
      get: async (tokenKey: string): Promise<number | null> => {
        // Why: `validateToken` 在 `keepToken: false`（本项目 verifyToken 恒传此值）下读取后立即删除，
        // 用原子 getDel 一次性消费，避免并发携带同一 x-captcha-token 多路登录全部通过。
        // 若未来需要 `keepToken: true`，必须改回非原子 get —— Cap.js 的 storage 钩子无法感知 keepToken。
        const raw = await backing.getDel(TOKEN_KEY_PREFIX + tokenKey)
        return raw === null ? null : Number.parseInt(raw, 10)
      },
      delete: async (tokenKey: string): Promise<void> => {
        // 上方 get 已原子删除；保留 delete 钩子满足接口，重复删除为幂等空操作
        await backing.del(TOKEN_KEY_PREFIX + tokenKey)
      },
      deleteExpired: async (): Promise<void> => {
        // 同上：TTL / `expires` 已覆盖过期清理
      },
    },
  }
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * 统一人机验证服务（`@cap.js/server` 官方 SHA-256 PoW + 对称 `StubLayer`）：
 * - 挑战与验证 token 全部桥接至 `RedisService`（live）或内存（stub），绝不落盘；
 * - `createChallenge` -> `redeemChallenge` -> `verifyToken` 三步一次性消费，`keepToken: false` 阻断重放。
 */
export class CaptchaService extends Context.Service<CaptchaService, CaptchaServiceShape>()(
  '@verluma/api/CaptchaService',
) {
  static layerCap(options: CaptchaLayerOptions = {}) {
    const challengeCount = clampInt(
      options.count ?? DEFAULT_CHALLENGE_COUNT,
      1,
      MAX_CHALLENGE_COUNT,
    )
    const challengeSize = clampInt(options.size ?? DEFAULT_CHALLENGE_SIZE, 1, MAX_CHALLENGE_SIZE)
    const challengeDifficulty = clampInt(
      options.difficulty ?? DEFAULT_CHALLENGE_DIFFICULTY,
      1,
      MAX_CHALLENGE_DIFFICULTY,
    )

    return Layer.effect(
      CaptchaService,
      Effect.gen(function* () {
        const redis = yield* RedisService
        const backing =
          redis.rawClient === undefined
            ? createMemoryCapBacking()
            : createRedisCapBacking(redis.rawClient)
        const events = ['beforeExit', 'SIGINT', 'SIGTERM', 'SIGQUIT'] as const
        const originalListeners = events.map((event) => ({
          event,
          listeners: new Set(process.listeners(event)),
        }))
        const cap = new Cap({
          noFSState: true,
          disableAutoCleanup: true,
          storage: createCapStorage(backing),
        })
        const capListeners = originalListeners.flatMap(({ event, listeners }) =>
          process
            .listeners(event)
            .filter((listener) => !listeners.has(listener))
            .map((listener) => ({ event, listener })),
        )
        // Cap.js 的 SIGINT/SIGTERM 会主动调用 process.exit()，抢先结束 bootstrap 的摘流；
        // 保留其 SIGQUIT 语义，但在 Scope 释放时移除所有剩余监听，避免持有 Redis 闭包。
        for (const { event, listener } of capListeners) {
          if (event === 'SIGINT' || event === 'SIGTERM') {
            process.removeListener(event, listener)
          }
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const { event, listener } of capListeners) {
              process.removeListener(event, listener)
            }
          }),
        )

        const createChallenge = Effect.fnUntraced(function* (_scene?: string) {
          const result = yield* Effect.tryPromise({
            try: () =>
              cap.createChallenge({
                challengeCount,
                challengeSize,
                challengeDifficulty,
              }),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: '生成人机验证挑战失败',
              }),
          })
          if (result.token === undefined) {
            return yield* appError('INTERNAL_SERVER_ERROR', undefined, {
              why: '人机验证挑战未返回令牌',
            })
          }
          return {
            provider: 'cap' as const,
            challenge: result.challenge,
            token: result.token,
            expires: result.expires,
          }
        })

        const redeemChallenge = Effect.fnUntraced(function* (params: {
          readonly token: string
          readonly solutions: readonly number[]
        }) {
          return yield* Effect.tryPromise({
            try: () =>
              cap.redeemChallenge({
                token: params.token,
                solutions: [...params.solutions],
              }),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: '人机验证兑换失败',
              }),
          })
        })

        const verifyToken = Effect.fnUntraced(function* (params: {
          readonly scene: string
          readonly token: string
        }) {
          const result = yield* Effect.tryPromise({
            try: () => cap.validateToken(params.token, { keepToken: false }),
            catch: (cause) =>
              appError('INTERNAL_SERVER_ERROR', undefined, {
                cause,
                why: '人机验证令牌核销失败',
              }),
          })
          if (!result.success) {
            return yield* appError('BAD_REQUEST', undefined, {
              message: '人机验证校验未通过或令牌已失效',
            })
          }
        })

        return CaptchaService.of({
          provider: 'cap',
          createChallenge,
          redeemChallenge,
          verifyToken,
        })
      }),
    )
  }

  /** 对称 Stub Layer：本地测试与无外部依赖开发态使用，拒绝空值与 `"invalid-captcha"` 令牌便于负向测试 */
  static layerStub() {
    return Layer.succeed(
      CaptchaService,
      CaptchaService.of({
        provider: 'stub',
        createChallenge: () =>
          Effect.succeed({
            provider: 'stub' as const,
            challenge: { c: 0, s: 0, d: 0 },
            token: 'stub-challenge' as const,
            expires: 0 as const,
          }),
        redeemChallenge: () =>
          Effect.succeed({
            success: true,
            token: 'stub-captcha-token',
            expires: 0,
          }),
        verifyToken: ({ token }) =>
          token.trim().length > 0 && token !== 'invalid-captcha'
            ? Effect.void
            : appError('BAD_REQUEST', undefined, { message: '人机验证校验未通过（Stub）' }),
      }),
    )
  }
}
