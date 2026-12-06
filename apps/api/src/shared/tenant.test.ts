import { assert, describe, expect, expectTypeOf, it, vi } from '@effect/vitest'
import { NonRetryableError } from '@hatchet-dev/typescript-sdk/v1'
import { handlerGen } from '@orpc/effect'
import { call, os } from '@orpc/server'
import { Context, Effect } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import {
  classifyTaskFailure,
  type EffectTaskContext,
  type RegisteredEffectTask,
} from '#infra/hatchet.layer'
import { CurrentWideEvent, createWideEventCollector } from '@verluma/runtime'

import { appError } from './errors.ts'
import { createOrpcEffectContextFromBase, type OrpcHandlerContext } from './orpc.ts'
import {
  createTenantMiddleware,
  CurrentTenant,
  defineTenantEffectTask,
  tenantObjectKey,
  tenantScopedKey,
  withCurrentTenant,
} from './tenant.ts'

const tenantId = '0195b4e2-abcd-7000-8000-000000000301'
const rawTenantId = tenantId.toUpperCase()
const requestContext = {
  traceId: 'tenant-test',
  ipAddress: null,
  userAgent: null,
  authMode: 'public',
  sessionId: null,
  user: null,
} as const

class TenantDirectory extends Context.Service<TenantDirectory, string>()('test/TenantDirectory') {}

describe('租户数据库上下文', () => {
  it.effect('将当前租户与原始操作一同委托给数据库，并返回操作结果', () =>
    Effect.gen(function* () {
      const unused = (): never => {
        throw new Error('不应调用其他数据库接口')
      }
      const operation = Effect.succeed({ total: 2 })
      const db = DbService.of({
        get adapterDb(): never {
          return unused()
        },
        createAdapterDb: unused,
        use: unused,
        executeRows: unused,
        withTransaction: unused,
        onAfterCommit: unused,
        withTenant: (_id, effect) => effect,
      })
      const delegate = vi.spyOn(db, 'withTenant')
      const result = yield* withCurrentTenant(operation).pipe(
        Effect.provideService(CurrentTenant, { tenantId }),
        Effect.provideService(DbService, db),
      )
      assert.lengthOf(delegate.mock.calls, 1)
      assert.strictEqual(delegate.mock.calls[0]?.[0], tenantId)
      assert.strictEqual(delegate.mock.calls[0]?.[1], operation)
      assert.deepEqual(result, { total: 2 })
    }),
  )
})

describe('租户中间件', () => {
  it('从上游服务解析租户并写入宽事件，下游保留原有服务', async () => {
    const collector = createWideEventCollector({
      kind: 'http',
      traceId: requestContext.traceId,
      startedAtMs: 0,
    })
    const context = createOrpcEffectContextFromBase(Context.make(TenantDirectory, rawTenantId), {
      requestContext,
      wideEvent: collector,
    })
    const resolve = vi.fn<Parameters<typeof createTenantMiddleware<TenantDirectory>>[0]>(
      ({ context }) => {
        expect(context.requestContext).toBe(requestContext)
        return Effect.map(TenantDirectory, (tenantId) => ({ tenantId }))
      },
    )
    const middleware = createTenantMiddleware<TenantDirectory>(resolve)
    const procedure = os
      .$context<OrpcHandlerContext<TenantDirectory>>()
      .use(middleware)
      .use(createTenantMiddleware<TenantDirectory>(resolve))
      .handler(
        handlerGen(function* () {
          return { current: yield* CurrentTenant, source: yield* TenantDirectory }
        }),
      )
    expect(await call(procedure, undefined, { context })).toEqual({
      current: { tenantId },
      source: rawTenantId,
    })
    expect(resolve).toHaveBeenCalledOnce()
    assert.strictEqual(collector.finalize(0).fields.tenantId, tenantId)
  })

  it('已注入时保留上下文引用并跳过解析', async () => {
    const base = Context.make(CurrentTenant, { tenantId })
    const context = createOrpcEffectContextFromBase(base, { requestContext })
    const resolve = vi.fn<Parameters<typeof createTenantMiddleware<never>>[0]>(() =>
      Effect.fail(appError('UNAUTHORIZED')),
    )
    const procedure = os
      .$context<OrpcHandlerContext>()
      .use(createTenantMiddleware(resolve))
      .handler(
        handlerGen(function* (options) {
          expect(options.context['effect/context']).toBe(context['effect/context'])
          return yield* CurrentTenant
        }),
      )
    expect(await call(procedure, undefined, { context })).toBe(Context.get(base, CurrentTenant))
    expect(resolve).not.toHaveBeenCalled()
  })

  it.each([
    ['VALIDATION_ERROR', Effect.succeed({ tenantId: '非法标识' })],
    ['UNAUTHORIZED', Effect.fail(appError('UNAUTHORIZED'))],
  ] as const)('以 %s 拒绝请求，跳过业务处理与租户宽事件记录', async (code, resolution) => {
    const collector = createWideEventCollector({
      kind: 'http',
      traceId: requestContext.traceId,
      startedAtMs: 0,
    })
    const context = createOrpcEffectContextFromBase(Context.empty(), {
      requestContext,
      wideEvent: collector,
    })
    const handler = vi.fn<() => string>(() => '已执行')
    const procedure = os
      .$context<OrpcHandlerContext>()
      .use(createTenantMiddleware(() => resolution))
      .handler(handler)
    await expect(call(procedure, undefined, { context })).rejects.toMatchObject({ code })
    expect(handler).not.toHaveBeenCalled()
    expect(collector.finalize(0).fields).not.toHaveProperty('tenantId')
  })
})

describe('租户键命名空间', () => {
  it('规范化租户并保留合法键段与路径段', () => {
    expect(tenantScopedKey(rawTenantId, '锁', 'resource')).toBe(`t:${tenantId}:锁:resource`)
    expect(tenantObjectKey(rawTenantId, '导出', '报表 1.csv')).toBe(
      `tenants/${tenantId}/导出/报表 1.csv`,
    )
  })
  it.each([tenantScopedKey, tenantObjectKey])(
    '%s 拒绝非法租户、缺失分段、空段与控制字符',
    (makeKey) => {
      expect(() => makeKey('非法标识', 'ok')).toThrow(/UUID/)
      expect(() => makeKey(tenantId)).toThrow(TypeError)
      for (const part of ['', 'a\u0000b', 'a\u007fb', 'a\u0085b']) {
        expect(() => makeKey(tenantId, 'ok', part)).toThrow(TypeError)
      }
    },
  )
  it.each(['a:b', 'a b', 'a\tb', 'a*b', 'a?b', 'a[b', 'a]b'])('拒绝含歧义的缓存键段 %j', (part) => {
    expect(() => tenantScopedKey(tenantId, part)).toThrow(TypeError)
  })
  it.each(['.', '..', 'a/b', 'a\\b', ' 路径', '路径 '])('拒绝非法对象路径段 %j', (part) => {
    expect(() => tenantObjectKey(tenantId, part)).toThrow(TypeError)
  })
})

describe('租户异步任务', () => {
  const ctx: EffectTaskContext = {
    taskName: 'tenant-test',
    traceId: 'tenant-test',
    runId: 'run',
    attempt: 1,
    signal: new AbortController().signal,
  }
  const inputSchema = z.object({ tenantId: z.string() })

  it.effect('向任务提供规范化租户、保留其他依赖并记录宽事件', () =>
    Effect.gen(function* () {
      const collector = createWideEventCollector({
        kind: 'job',
        traceId: ctx.traceId,
        startedAtMs: 0,
      })
      const task = defineTenantEffectTask({
        name: ctx.taskName,
        inputSchema,
        run: (_input, step) =>
          Effect.gen(function* () {
            assert.strictEqual(step, ctx)
            return { tenant: yield* CurrentTenant, source: yield* TenantDirectory }
          }),
      })
      expectTypeOf(task).toEqualTypeOf<
        RegisteredEffectTask<TenantDirectory, z.infer<typeof inputSchema>>
      >()
      const result = yield* task
        .execute({ tenantId: rawTenantId }, ctx)
        .pipe(
          Effect.provideService(CurrentWideEvent, collector),
          Effect.provideService(TenantDirectory, 'worker'),
        )
      assert.deepEqual(result, { tenant: { tenantId }, source: 'worker' })
      assert.strictEqual(collector.finalize(0).fields.tenantId, tenantId)
    }),
  )

  it.effect('非法租户返回不可重试的校验错误并跳过任务', () =>
    Effect.gen(function* () {
      const run = vi.fn<() => Effect.Effect<{ ok: boolean }>>(() => Effect.succeed({ ok: true }))
      const task = defineTenantEffectTask({ name: ctx.taskName, inputSchema, run })
      const failure = yield* Effect.flip(task.execute({ tenantId: '非法标识' }, ctx))
      assert.propertyVal(failure, 'code', 'VALIDATION_ERROR')
      assert.instanceOf(classifyTaskFailure(failure), NonRetryableError)
      assert.isEmpty(run.mock.calls)
    }),
  )
})
