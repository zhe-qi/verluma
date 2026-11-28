import { randomBytes, randomUUID } from 'node:crypto'

import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { type AppError } from '#shared/errors'
import { CurrentActor, type AuthenticatedUser } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { departments } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import { findDepartmentForShareRepo } from './repo.ts'
import { createDepartment } from './service.ts'

const MEMBER_USER_ID = '0195b4e2-0000-7000-8000-000000000202'

function makeActor(): AuthenticatedUser {
  return {
    id: MEMBER_USER_ID,
    email: 'member@verluma.dev',
    name: '研发成员',
    departmentId: null,
    isSuperAdmin: true,
    isDisabled: false,
    dataScope: 'ALL',
    visibleDepartmentIds: [],
    roles: [],
  }
}

function extractErrorCode<A>(exit: Exit.Exit<A, unknown>): string | null {
  if (Exit.isSuccess(exit)) {
    return null
  }
  return (Cause.squash(exit.cause) as AppError).code
}

function makeInput(parentId: string) {
  return {
    parentId,
    code: `D${randomBytes(4).toString('hex')}`,
    name: '测试子部门',
    sortOrder: 0,
    status: 'active' as const,
  }
}

async function runCreateDepartment(harness: PgliteTestHarness, parentId: string) {
  return Effect.runPromiseExit(
    createDepartment(makeInput(parentId)).pipe(
      Effect.provideService(CurrentActor, makeActor()),
      Effect.provide(Layer.mergeAll(harness.dbLayer, AuditService.layerStub(), AuthzService.layer)),
    ),
  )
}

describe('departments.create 父部门行锁与软删除竞态', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  it('父部门不存在时在事务内显式返回 NOT_FOUND', async () => {
    const exit = await runCreateDepartment(harness, randomUUID())
    expect(extractErrorCode(exit)).toBe('NOT_FOUND')
  })

  it('父部门已软删除时加锁校验返回 NOT_FOUND，禁止创建孤儿部门', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const parentId = randomUUID()
    await pgDb.insert(departments).values({
      id: parentId,
      code: `P${randomBytes(4).toString('hex')}`,
      name: '已软删父部门',
      ancestors: '/',
      sortOrder: 0,
      status: 'active',
    })
    const deletedAt = Temporal.Instant.fromEpochMilliseconds(
      await Effect.runPromise(Clock.currentTimeMillis),
    )
    await pgDb.update(departments).set({ deletedAt }).where(eq(departments.id, parentId))

    const exit = await runCreateDepartment(harness, parentId)
    expect(extractErrorCode(exit)).toBe('NOT_FOUND')

    const children = await pgDb
      .select({ id: departments.id })
      .from(departments)
      .where(eq(departments.parentId, parentId))
    expect(children).toHaveLength(0)
  })

  it('事务内父部门查询实际使用 FOR SHARE 行锁', async () => {
    using query = vi.spyOn(harness.pg, 'query')
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.withTransaction(
          findDepartmentForShareRepo('0195b4e2-0000-7000-8000-000000000001'),
        )
      }).pipe(Effect.provide(harness.dbLayer)),
    )
    expect(
      query.mock.calls.some(([statement]) => /from "departments".*for share/i.test(statement)),
    ).toBe(true)
  })

  it('父部门有效时通过加锁查询读取并成功创建子部门', async () => {
    const pgDb = drizzle({ client: harness.pg })
    const parentId = randomUUID()
    await pgDb.insert(departments).values({
      id: parentId,
      code: `P${randomBytes(4).toString('hex')}`,
      name: '有效父部门',
      ancestors: '/',
      sortOrder: 0,
      status: 'active',
    })

    const exit = await runCreateDepartment(harness, parentId)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) {
      return
    }
    expect(exit.value.parentId).toBe(parentId)
    expect(exit.value.ancestors).toBe(`/${parentId}`)
  })
})
