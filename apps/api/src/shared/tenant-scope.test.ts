import { pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'
import * as fc from 'fast-check'
import { describe, expect, it as baseTest } from 'vitest'

import { DbService } from '#infra/db.layer'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { assertTenantIsolation } from '#testing/tenant-isolation'
import { type DataScopeType } from '@verluma/contract/enums'
import { TENANT_SETTING_KEY, tenantColumns } from '@verluma/db/columns'

import { canAccessRow, resolveDataScope } from './data-scope/plan.ts'
import { toScopeSql } from './data-scope/sql.ts'

const records = pgTable('rls_opt_in_records', {
  ...tenantColumns,
  label: text('label').notNull(),
  ownerId: uuid('owner_id'),
  departmentId: uuid('department_id'),
})

const tenantA = '0195b4e2-0000-7000-8000-aaaaaaaaaaaa'
const tenantB = '0195b4e2-0000-7000-8000-bbbbbbbbbbbb'
const ownerIds = [
  '0195b4e2-0000-7000-8000-000000000001',
  '0195b4e2-0000-7000-8000-000000000002',
] as const
const deptIds = [
  '0195b4e2-0000-7000-8000-000000000011',
  '0195b4e2-0000-7000-8000-000000000012',
  '0195b4e2-0000-7000-8000-000000000013',
] as const
const scopes = [
  'ALL',
  'DEPT_AND_CHILDREN',
  'CUSTOM',
  'DEPT_ONLY',
  'SELF_ONLY',
] as const satisfies readonly DataScopeType[]

// 两个租户各有完全相同的 owner / department 组合，保证租户和 scope 都各自有反例。
const rows = [tenantA, tenantB].flatMap((tenantId, tenantIndex) =>
  [...ownerIds, null].flatMap((ownerId, ownerIndex) =>
    [...deptIds, null].map((departmentId, deptIndex) => ({
      tenantId,
      label: `${tenantIndex}-${ownerIndex}-${deptIndex}`,
      ownerId,
      departmentId,
    })),
  ),
)

const actorArb = fc.record({
  id: fc.constantFrom(...ownerIds),
  isSuperAdmin: fc.boolean(),
  departmentId: fc.constantFrom(...deptIds, null),
  visibleDepartmentIds: fc.subarray([...deptIds]),
})

describe('租户 RLS 与行级数据范围', () => {
  const it = baseTest.extend('harness', async ({ signal }, { onCleanup }) => {
    const harness = await createPgliteTestHarness()
    onCleanup(() => harness.close())
    signal.throwIfAborted()
    // 沿用正式迁移中的验证表与策略，只在隔离的测试库增加范围列。
    await harness.pg.exec(
      'ALTER TABLE rls_opt_in_records ADD COLUMN owner_id uuid, ADD COLUMN department_id uuid',
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        for (const tenantId of [tenantA, tenantB]) {
          yield* db.withTenant(
            tenantId,
            db.use((d) =>
              d.insert(records).values(rows.filter((row) => row.tenantId === tenantId)),
            ),
          )
        }
      }).pipe(Effect.provide(harness.dbLayer)),
    )
    return harness
  })

  it('空集在真实列表、计数与批量修改中都不匹配任何记录', async ({ harness }) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const actor = {
          id: ownerIds[0],
          isSuperAdmin: false,
          departmentId: deptIds[0],
          isDisabled: false,
          roles: [],
        }
        const plan = resolveDataScope(actor, 'user:write')
        expect(plan).toEqual({ kind: 'NONE' })
        expect(canAccessRow(actor, 'user:write', rows[0]!)).toBe(false)
        yield* db.withTenant(
          tenantA,
          Effect.gen(function* () {
            expect(yield* db.use((d) => d.$count(records))).toBeGreaterThan(0)
            for (const where of [
              toScopeSql(plan, {
                ownerIdCol: records.ownerId,
                departmentIdCol: records.departmentId,
              }),
              toScopeSql({ kind: 'SELF', ownerId: actor.id }, {}),
            ]) {
              expect(yield* db.use((d) => d.select().from(records).where(where))).toHaveLength(0)
              expect(yield* db.use((d) => d.$count(records, where))).toBe(0)
              expect(
                yield* db.use((d) =>
                  d.update(records).set({ label: '越界' }).where(where).returning(),
                ),
              ).toHaveLength(0)
            }
          }),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
    )
  })

  it.for(
    [
      { name: '有部门', hasDepartments: true },
      { name: '无部门', hasDepartments: false },
    ].filter(({ hasDepartments }) => !hasDepartments || hasDepartmentScope),
  )(
    '$name · 只返回当前租户与数据范围的交集',
    { timeout: 30_000 },
    async ({ hasDepartments }, { harness }) => {
      await fc.assert(
        fc.property(actorArb, (actor) =>
          Effect.runPromise(
            Effect.gen(function* () {
              const db = yield* DbService
              const { id, isSuperAdmin, departmentId, visibleDepartmentIds } = actor
              for (const roleScope of scopes) {
                const boundId = !hasDepartments
                  ? null
                  : roleScope === 'DEPT_ONLY'
                    ? departmentId
                    : roleScope === 'DEPT_AND_CHILDREN'
                      ? (visibleDepartmentIds[0] ?? null)
                      : null
                const principal = {
                  id,
                  isDisabled: false,
                  isSuperAdmin,
                  departmentId: hasDepartments ? departmentId : null,
                  departmentIds: boundId ? [boundId] : [],
                  roles: [
                    {
                      id: 'role',
                      code: 'reader',
                      dataScope: roleScope,
                      departmentId: boundId,
                      subtreeDepartmentIds: hasDepartments ? visibleDepartmentIds : [],
                      permissions: ['user:read'],
                      scopeOverrides: [],
                      customDepartmentIds: hasDepartments ? visibleDepartmentIds : [],
                    },
                  ],
                } as const
                const plan = resolveDataScope(principal, 'user:read')
                const where = toScopeSql(plan, {
                  ownerIdCol: records.ownerId,
                  departmentIdCol: hasDepartments ? records.departmentId : undefined,
                })

                const expected = (tenantId: string) =>
                  rows
                    .filter((row) => {
                      if (row.tenantId !== tenantId) {
                        return false
                      }
                      if (isSuperAdmin || roleScope === 'ALL') {
                        return true
                      }
                      if (
                        (roleScope === 'DEPT_ONLY' || roleScope === 'DEPT_AND_CHILDREN') &&
                        !boundId
                      ) {
                        return false
                      }
                      if (row.ownerId === id) {
                        return true
                      }
                      if (!hasDepartments || row.departmentId === null) {
                        return false
                      }
                      if (roleScope === 'DEPT_ONLY') {
                        return row.departmentId === departmentId
                      }
                      return (
                        (roleScope === 'DEPT_AND_CHILDREN' || roleScope === 'CUSTOM') &&
                        visibleDepartmentIds.includes(row.departmentId)
                      )
                    })
                    .map(({ label }) => ({ label }))

                expect(
                  rows
                    .filter(
                      (row) =>
                        row.tenantId === tenantA && canAccessRow(principal, 'user:read', row),
                    )
                    .map(({ label }) => ({ label })),
                ).toEqual(expected(tenantA))
                yield* assertTenantIsolation({
                  tenantA,
                  tenantB,
                  seed: () => Effect.void,
                  readVisible: () =>
                    db.use((d) =>
                      d
                        .select({ label: records.label })
                        .from(records)
                        .where(where)
                        .orderBy(records.label),
                    ),
                  expectedA: expected(tenantA),
                  expectedB: expected(tenantB),
                })
              }
            }).pipe(Effect.provide(harness.dbLayer)),
          ),
        ),
        {
          numRuns: 20,
          examples: [
            [
              {
                id: ownerIds[0],
                isSuperAdmin: false,
                departmentId: deptIds[0],
                visibleDepartmentIds: [deptIds[0], deptIds[1]],
              },
            ],
            [
              {
                id: ownerIds[1],
                isSuperAdmin: true,
                departmentId: null,
                visibleDepartmentIds: [],
              },
            ],
          ],
        },
      )
      // 下一次查询可能复用同一个连接，最后一次 withTenant 也必须恢复会话状态。
      const session = await harness.pg.query(
        "SELECT NULLIF(current_setting($1, true), '') AS tenant",
        [TENANT_SETTING_KEY],
      )
      expect(session.rows).toEqual([{ tenant: null }])
    },
  )
})
