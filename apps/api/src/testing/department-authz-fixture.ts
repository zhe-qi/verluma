import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Effect, Exit, Layer } from 'effect'
import { beforeAll } from 'vitest'

import { type AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { type HatchetService } from '#infra/hatchet.layer'
import { SessionStoreService } from '#infra/session-store'
import { type AppError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, hatchetLayerStub } from '#testing/stubs/index'
import { roleDepartments, roles, userRoles } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

export const MEMBER_ID = '0195b4e2-0000-7000-8000-000000000202'
export const DEPT_ENGINEERING_ID = '0195b4e2-0000-7000-8000-000000000002'
export const TEST_DEPT_ADMIN_ROLE_ID = '0195b4e2-0000-7000-8000-000000000198'
export const ACCOUNT_ROLE_ID = '0195b4e2-0000-7000-8000-000000000197'
const DEPT_ADMIN_PERMISSIONS = [
  'user:read',
  'user:write',
  'department:read',
  'department:write',
] as const

export function useDepartmentAuthzFixture() {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    return () => harness.close()
  })
  beforeAll(async () => {
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  function makeDeptAdminActor(): AuthenticatedUser {
    return {
      id: MEMBER_ID,
      email: 'member@verluma.dev',
      name: '部门管理员',
      departmentId: DEPT_ENGINEERING_ID,
      departmentIds: [DEPT_ENGINEERING_ID],
      isSuperAdmin: false,
      isDisabled: false,
      roles: [
        {
          id: TEST_DEPT_ADMIN_ROLE_ID,
          code: 'dept_admin',
          permissions: DEPT_ADMIN_PERMISSIONS,
          departmentId: DEPT_ENGINEERING_ID,
          dataScope: 'DEPT_ONLY',
          scopeOverrides: [],
          customDepartmentIds: [],
        },
        {
          id: ACCOUNT_ROLE_ID,
          code: 'role_admin',
          dataScope: 'CUSTOM',
          permissions: ['role:read', 'role:write'],
          customDepartmentIds: [DEPT_ENGINEERING_ID],
          scopeOverrides: [],
        },
      ],
    }
  }

  function makeContext(actor: AuthenticatedUser): RequestContext {
    return {
      traceId: 'trace-test-escalation',
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
      authMode: 'cookie',
      sessionId: 'sess-dept-admin',
      user: actor,
    }
  }

  function runAs<A>(
    actor: AuthenticatedUser,
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | SessionStoreService | CurrentActor
    >,
  ) {
    const testLayer = Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      auditLayerStub(),
      hatchetLayerStub(),
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
    )
    return Effect.exit(
      harness
        .runInRollbackTx(() =>
          Effect.gen(function* () {
            // 角色与部门范围断言使用真实数据库主体，测试授权只在当前回滚事务生效。
            if (actor.id === MEMBER_ID) {
              const db = yield* DbService
              yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.userId, MEMBER_ID)))
              yield* db.use((d) =>
                d.insert(roles).values({
                  id: TEST_DEPT_ADMIN_ROLE_ID,
                  code: 'dept_admin',
                  name: '测试部门管理员',
                  dataScope: actor.roles[0]!.dataScope,
                  permissions: [...DEPT_ADMIN_PERMISSIONS],
                }),
              )
              yield* db.use((d) =>
                d.insert(roles).values({
                  id: ACCOUNT_ROLE_ID,
                  code: 'role_admin',
                  name: '角色管理',
                  dataScope: 'CUSTOM',
                  permissions: ['role:read', 'role:write'],
                }),
              )
              yield* db.use((d) =>
                d
                  .insert(roleDepartments)
                  .values({ roleId: ACCOUNT_ROLE_ID, departmentId: DEPT_ENGINEERING_ID }),
              )
              yield* db.use((d) =>
                d.insert(userRoles).values([
                  {
                    userId: MEMBER_ID,
                    roleId: TEST_DEPT_ADMIN_ROLE_ID,
                    departmentId: DEPT_ENGINEERING_ID,
                  },
                  { userId: MEMBER_ID, roleId: ACCOUNT_ROLE_ID },
                ]),
              )
            }
            return yield* effect
          }),
        )
        .pipe(
          Effect.provideService(CurrentRequestContext, makeContext(actor)),
          Effect.provideService(CurrentActor, actor),
          Effect.provide(testLayer),
        ),
    )
  }

  function runAsDeptAdmin<A>(
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | SessionStoreService | CurrentActor
    >,
  ) {
    return runAs(makeDeptAdminActor(), effect)
  }

  return {
    get harness() {
      return harness
    },
    runAs,
    runAsDeptAdmin,
    makeDeptAdminActor,
    makeContext,
  }
}

export function extractErrorCode<A>(exit: Exit.Exit<A, unknown>): string | null {
  if (Exit.isSuccess(exit)) {
    return null
  }
  const failure = Cause.squash(exit.cause) as AppError
  return failure.code
}
