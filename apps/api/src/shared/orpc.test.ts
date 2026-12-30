import { ORPCError } from '@orpc/client'
import { call, os } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { Context, Effect } from 'effect'
import { describe, expect, it } from 'vitest'

import { mapPgError } from '#infra/db.layer'
import { requireAuthMiddleware, type AppRouterContext } from '#shared/router-context'
import { accessMeta } from '@verluma/contract'
import { createWideEventCollector, type WideEventCollector } from '@verluma/runtime'

import { appError, CapacityUnavailable, type AppError } from './errors.ts'
import {
  createAccessMetaInterceptor,
  createOrpcEffectContextFromBase,
  handlerGen,
  ORPC_ERROR_STATUS_MAP,
} from './orpc.ts'
import { CurrentActor, type AuthenticatedUser } from './request-context.ts'

const USER: AuthenticatedUser = {
  id: '0195b4e2-0000-7000-8000-000000000301',
  email: 'orpc-wrap-probe@verluma.dev',
  name: '宽事件探针',
  departmentId: null,
  isSuperAdmin: false,
  isDisabled: false,
  roles: [],
}

/** 记录 `recordError` 调用次数，用于断言双层 `effect/wrap` 不会重复覆写宽事件。 */
function createCountingCollector(): {
  readonly collector: WideEventCollector
  readonly recordErrorCalls: () => number
} {
  const base = createWideEventCollector({
    kind: 'http',
    traceId: 'trace-orpc-wrap',
    startedAtMs: 0,
  })
  let calls = 0
  const collector: WideEventCollector = {
    ...base,
    recordError(info) {
      calls += 1
      base.recordError(info)
    },
  }
  return { collector, recordErrorCalls: () => calls }
}

/**
 * 构造真实挂载 `requireAuthMiddleware` 的过程：`middlewareGen` 与 `handlerGen` 会各调用一次
 * `effect/wrap`，从而复现内层已规范化的错误被外层再次覆写的缺陷场景。
 */
function createProcedure(handler: Parameters<typeof handlerGen>[0]) {
  return os.$context<AppRouterContext>().use(requireAuthMiddleware).handler(handlerGen(handler))
}

function createContext(collector: WideEventCollector): AppRouterContext {
  // 以宽泛的 `object` 占位服务类型（`Context` 对服务类型逆变），测试仅注入所需的 `CurrentActor`。
  const baseContext = Context.add(Context.makeUnsafe<object>(new Map()), CurrentActor, USER)
  return createOrpcEffectContextFromBase(baseContext, {
    requestContext: {
      traceId: 'trace-orpc-wrap',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: 'sess-orpc-wrap',
      user: USER,
    },
    wideEvent: collector,
  })
}

async function callAndCatch(
  procedure: ReturnType<typeof createProcedure>,
  context: AppRouterContext,
): Promise<unknown> {
  return call(procedure, undefined, { context }).catch((error: unknown) => error)
}

it.each([true, false])(
  '账号设置例外由元数据控制，不随路由名称变化（预解析=%s）',
  async (preloaded) => {
    const base = createContext(createCountingCollector().collector)
    const user = { ...USER, mustChangePassword: true }
    const fresh: boolean[] = []
    const context: AppRouterContext = {
      ...base,
      requestContext: { ...base.requestContext, user: preloaded ? user : null },
      resolveIdentity: (refresh) => {
        fresh.push(refresh === true)
        return Effect.succeed({ sessionId: 'sess', user })
      },
    }
    const self = { auth: 'authenticated', scope: 'admin', permission: 'self' } as const
    const procedure = os.$context<AppRouterContext>()
    const handler = new RPCHandler<AppRouterContext>(
      {
        auth: { me: procedure.meta(accessMeta(self)).handler(() => true) },
        renamed: procedure
          .meta(accessMeta({ ...self, freshIdentity: true, allowDuringAccountSetup: true }))
          .handler(() => true),
      },
      {
        errorStatuses: ORPC_ERROR_STATUS_MAP,
        clientInterceptors: [createAccessMetaInterceptor('rpc')],
      },
    )
    const request = async (path: string) => {
      const { response } = await handler.handle(
        new Request('http://localhost/' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ json: {} }),
        }),
        { context },
      )
      return response?.json()
    }
    expect(await request('auth/me')).toMatchObject({ json: { code: 'PASSWORD_CHANGE_REQUIRED' } })
    expect(await request('renamed')).toEqual({ json: true })
    expect(fresh).toEqual(preloaded ? [] : [false, true])
  },
)

describe('wrapEffectWithWideEvent 双层包裹', () => {
  it('容量不足的响应和宽事件使用同一标准错误码', async () => {
    const { collector, recordErrorCalls } = createCountingCollector()
    const procedure = createProcedure(function* () {
      return yield* new CapacityUnavailable({ message: '容量不足' })
    })
    const error = await callAndCatch(procedure, createContext(collector))
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(collector.finalize(0)).toMatchObject({
      errorTag: 'CapacityUnavailable',
      errorCode: 'SERVICE_UNAVAILABLE',
    })
    expect(recordErrorCalls()).toBe(1)
  })

  it.each([false, true])(
    '23505 宽事件只记录 SQLSTATE、操作和约束名（DB 已映射=%s）',
    async (mapped) => {
      const { collector } = createCountingCollector()
      const value = 'duplicate@example.test'
      const pgError = Object.assign(new Error('数据库驱动异常'), {
        code: '23505',
        constraint: 'user_email_unique',
        detail: `Key (email)=(${value}) already exists.`,
        table: 'user',
      })
      const wrapped = new Error(`查询参数：${value}`, { cause: pgError })
      const procedure = createProcedure(function* () {
        return yield* Effect.fail((mapped ? mapPgError(wrapped) : wrapped) as AppError)
      })
      const error = await callAndCatch(procedure, createContext(collector))
      expect(error).toBeInstanceOf(ORPCError)
      expect(error).toMatchObject({ code: 'UNIQUE_VIOLATION' })
      expect((error as Error).cause).toBeUndefined()
      const payload = collector.finalize(0)
      expect(payload.why).toBe('SQLSTATE=23505 operation=write constraint=user_email_unique')
      expect(JSON.stringify(payload)).not.toContain(value)
    },
  )

  it('保留 handler 抛出 AppError 的原始 errorTag/errorCode/why/fix，不被外层覆写为 ORPCError', async () => {
    const { collector, recordErrorCalls } = createCountingCollector()
    const procedure = createProcedure(function* () {
      return yield* appError(
        'NOT_FOUND',
        { resource: '订单' },
        { why: '订单记录不存在，疑似已被删除', fix: '刷新列表后重试' },
      )
    })

    const error = await callAndCatch(procedure, createContext(collector))

    expect(error).toBeInstanceOf(ORPCError)
    expect((error as ORPCError<string, unknown>).code).toBe('NOT_FOUND')
    const payload = collector.finalize(0)
    expect(payload.errorTag).toBe('AppError')
    expect(payload.errorCode).toBe('NOT_FOUND')
    expect(payload.why).toBe('订单记录不存在，疑似已被删除')
    expect(payload.fix).toBe('刷新列表后重试')
    expect(recordErrorCalls()).toBe(1)
  })

  it('保留 handler 未预期 Defect 的真实错误信息，不被外层覆写为 ORPCError', async () => {
    const { collector, recordErrorCalls } = createCountingCollector()
    const procedure = createProcedure(function* () {
      return yield* Effect.die(new Error('数据库连接池已耗尽'))
    })

    const error = await callAndCatch(procedure, createContext(collector))

    expect(error).toBeInstanceOf(ORPCError)
    expect((error as ORPCError<string, unknown>).code).toBe('INTERNAL_SERVER_ERROR')
    const payload = collector.finalize(0)
    expect(payload.errorTag).not.toBe('ORPCError')
    expect(payload.errorTag).toBe('Error')
    expect(payload.why).toBe('数据库连接池已耗尽')
    expect(payload.errorCode).toBeUndefined()
    expect(recordErrorCalls()).toBe(1)
  })
})
