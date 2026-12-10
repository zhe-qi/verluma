import { pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { Effect } from 'effect'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, it } from 'vitest'

import { DbService } from '#infra/db.layer'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { assertTenantIsolation } from '#testing/tenant-isolation'
import { type DataScopeType } from '@verluma/contract/enums'
import { tenantColumns } from '@verluma/db/columns'

import { resolveBaseScope, resolveDataScope } from './scope-plan.ts'
import { toScopeSql } from './scope-sql.ts'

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
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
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
  }, 30_000)

  afterAll(() => harness?.close())

  it.each(
    [
      { name: '有部门', hasDepartments: true },
      { name: '无部门', hasDepartments: false },
    ].filter(({ hasDepartments }) => !hasDepartments || hasDepartmentScope),
  )(
    '$name · 只返回当前租户与数据范围的交集',
    async ({ hasDepartments }) => {
      await fc.assert(
        fc.asyncProperty(actorArb, (actor) =>
          Effect.runPromise(
            Effect.gen(function* () {
              const db = yield* DbService
              const { id, isSuperAdmin, departmentId, visibleDepartmentIds } = actor
              for (const roleScope of scopes) {
                const dataScope = hasDepartments
                  ? roleScope
                  : resolveBaseScope(isSuperAdmin, [{ dataScope: roleScope }])
                const plan = resolveDataScope({ ...actor, dataScope })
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
                      if (isSuperAdmin || roleScope === 'ALL' || row.ownerId === id) {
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
    },
    30_000,
  )
})
