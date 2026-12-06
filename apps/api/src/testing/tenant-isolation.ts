import { Effect, Exit } from 'effect'
import { assert } from 'vitest'

import { DbService } from '#infra/db.layer'

interface TenantIsolationOptions<TItem, RSeed, RRead, RWrite> {
  readonly tenantA?: string
  readonly tenantB?: string
  readonly seed: (tenants: {
    readonly tenantA: string
    readonly tenantB: string
  }) => Effect.Effect<void, unknown, RSeed>
  readonly readVisible: () => Effect.Effect<readonly TItem[], unknown, RRead>
  readonly expectedA: readonly TItem[]
  readonly expectedB: readonly TItem[]
  readonly attemptCrossTenantWrite?: (context: {
    readonly activeTenantId: string
    readonly foreignTenantId: string
  }) => Effect.Effect<unknown, unknown, RWrite>
}

/**
 * 在外层事务之外运行，使用配置了非特权角色的 DbService。
 * 夹具需先提交，读取回调应保持稳定顺序并交由 RLS 过滤租户。
 */
export const assertTenantIsolation = Effect.fnUntraced(function* <
  TItem,
  RSeed,
  RRead,
  RWrite = never,
>({
  tenantA = '0195b4e2-0000-7000-8000-aaaaaaaaaaaa',
  tenantB = '0195b4e2-0000-7000-8000-bbbbbbbbbbbb',
  seed,
  readVisible,
  expectedA,
  expectedB,
  attemptCrossTenantWrite,
}: TenantIsolationOptions<TItem, RSeed, RRead, RWrite>) {
  const db = yield* DbService
  yield* seed({ tenantA, tenantB })

  assert.deepStrictEqual(
    yield* db.withTransaction(readVisible()),
    [],
    '未设置租户时不得读取任何记录',
  )
  assert.deepStrictEqual(
    yield* db.withTenant(tenantA, readVisible()),
    expectedA,
    '租户 A 的可见记录',
  )
  assert.deepStrictEqual(
    yield* db.withTenant(tenantB, readVisible()),
    expectedB,
    '租户 B 的可见记录',
  )

  if (attemptCrossTenantWrite) {
    const exit = yield* Effect.exit(
      db.withTenant(
        tenantA,
        attemptCrossTenantWrite({ activeTenantId: tenantA, foreignTenantId: tenantB }),
      ),
    )
    assert.isTrue(Exit.isFailure(exit), '租户 A 写入租户 B 的记录时必须失败')
    assert.deepStrictEqual(
      yield* db.withTenant(tenantB, readVisible()),
      expectedB,
      '租户 B 的记录不得被跨租户写入改变',
    )
  }
})
