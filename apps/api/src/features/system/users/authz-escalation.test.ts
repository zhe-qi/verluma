import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll } from 'vitest'

import {
  createDepartment,
  listDepartments,
  removeDepartment,
  updateDepartment,
} from '#features/system/departments/service'
import { createExportJob } from '#features/system/exports/service'
import {
  assignRoleMembers,
  createRole,
  removeRole,
  removeRoleMembers,
  updateRole,
} from '#features/system/roles/service'
import { revokeOnlineSession } from '#features/system/sessions/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { type AppError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { instantToDate } from '@verluma/db/columns'
import { departments, roleDepartments, roles, sessions, userRoles, users } from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  createUser,
  removeUser,
  resetUserPassword,
  updateUser,
} from './service.ts'

const SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000201'
const MEMBER_ID = '0195b4e2-0000-7000-8000-000000000202'
const DEPT_ENGINEERING_ID = '0195b4e2-0000-7000-8000-000000000002'
const DEPT_OTHER_ID = '0195b4e2-0000-7000-8000-000000000001'
const ADMIN_ROLE_ID = '0195b4e2-0000-7000-8000-000000000101'
const DEPT_MANAGER_ROLE_ID = '0195b4e2-0000-7000-8000-000000000102'
const HIGHER_PEER_USER_ID = '0195b4e2-0000-7000-8000-000000000298'
const JUNIOR_PEER_USER_ID = '0195b4e2-0000-7000-8000-000000000299'
const SUPER_SESSION_ID = '0195b4e2-0000-7000-8000-000000000901'
const HIGHER_SESSION_ID = '0195b4e2-0000-7000-8000-000000000902'
const JUNIOR_SESSION_ID = '0195b4e2-0000-7000-8000-000000000903'
const CUSTOM_OUT_SCOPE_ROLE_ID = '0195b4e2-0000-7000-8000-000000000211'
const ASSIGNABLE_ROLE_ID = '0195b4e2-0000-7000-8000-000000000212'
const CUSTOM_TARGET_USER_ID = '0195b4e2-0000-7000-8000-000000000213'
const OUT_OF_SCOPE_LEADER_ID = '0195b4e2-0000-7000-8000-000000000214'
const SOFT_DELETED_ROLE_ID = '0195b4e2-0000-7000-8000-000000000215'
const CUSTOM_BLOCK_ROLE_ID = '0195b4e2-0000-7000-8000-000000000216'
const SOFT_DELETED_DEPT_ID = '0195b4e2-0000-7000-8000-000000000217'
const CUSTOM_BLOCK_DEPT_ID = '0195b4e2-0000-7000-8000-000000000218'
const SOFT_DELETED_USER_ID = '0195b4e2-0000-7000-8000-000000000219'

describe('用户与角色管理防提权守卫（PGlite + Cedar WASM）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function makeDeptAdminActor(): AuthenticatedUser {
    return {
      id: MEMBER_ID,
      email: 'member@verluma.dev',
      name: '部门管理员',
      departmentId: DEPT_ENGINEERING_ID,
      isSuperAdmin: false,
      isDisabled: false,
      dataScope: 'DEPT_ONLY',
      visibleDepartmentIds: [DEPT_ENGINEERING_ID],
      roles: [
        {
          id: DEPT_MANAGER_ROLE_ID,
          code: 'dept_admin',
          permissions: ['user:read', 'user:write', 'role:read', 'role:write', 'session:revoke'],
        },
      ],
    }
  }

  function makeSuperAdminActor(): AuthenticatedUser {
    return {
      id: SUPER_ADMIN_ID,
      email: 'admin@verluma.dev',
      name: '系统超管',
      departmentId: DEPT_OTHER_ID,
      isSuperAdmin: true,
      isDisabled: false,
      dataScope: 'ALL',
      visibleDepartmentIds: [],
      roles: [{ id: ADMIN_ROLE_ID, code: 'super_admin', permissions: [] }],
    }
  }

  function makeDeptTreeAdminActor(): AuthenticatedUser {
    return {
      ...makeDeptAdminActor(),
      dataScope: 'DEPT_AND_CHILDREN',
      visibleDepartmentIds: [DEPT_ENGINEERING_ID],
      subtreeDepartmentIds: [DEPT_ENGINEERING_ID],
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
      DbService | AuthzService | AuditService | HatchetService | CurrentActor
    >,
  ) {
    const testLayer = Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      AuditService.layerStub(),
      HatchetService.layerStub(),
    )
    return Effect.exit(
      harness
        .runInRollbackTx(() => effect)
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
      DbService | AuthzService | AuditService | HatchetService | CurrentActor
    >,
  ) {
    return runAs(makeDeptAdminActor(), effect)
  }

  function runAsSuperAdmin<A>(
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | CurrentActor
    >,
  ) {
    return runAs(makeSuperAdminActor(), effect)
  }

  function runAsDeptTreeAdmin<A>(
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | CurrentActor
    >,
  ) {
    return runAs(makeDeptTreeAdminActor(), effect)
  }

  function extractErrorCode<A>(exit: Exit.Exit<A, unknown>): string | null {
    if (Exit.isSuccess(exit)) {
      return null
    }
    const failure = Cause.squash(exit.cause) as AppError
    return failure.code
  }

  it.effect('间接修改角色权限、范围、启停与自定义部门前校验现有成员', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const role = yield* createRole({
            code: 'scoped_member_check',
            name: '受限成员',
            permissions: [],
            customDepartmentIds: [],
            dataScope: 'SELF_ONLY',
            status: 'active',
          })
          yield* db.use((d) =>
            d.insert(userRoles).values({ roleId: role.id, userId: SUPER_ADMIN_ID }),
          )
          for (const patch of [
            { permissions: ['user:read' as const] },
            { dataScope: 'DEPT_ONLY' as const },
            { status: 'disabled' as const },
            { dataScope: 'CUSTOM' as const, customDepartmentIds: [DEPT_ENGINEERING_ID] },
          ]) {
            assert.equal(
              extractErrorCode(yield* Effect.exit(updateRole({ id: role.id, ...patch }))),
              'FORBIDDEN',
            )
          }
        }),
      )
      assert.isTrue(Exit.isSuccess(exit))
    }),
  )

  it.effect('角色改为 DEPT_ONLY 时范围外的普通成员阻止整笔更新', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const role = yield* createRole({
            code: 'other_dept_member',
            name: '跨部门角色',
            permissions: [],
            customDepartmentIds: [],
            dataScope: 'SELF_ONLY',
            status: 'active',
          })
          yield* db.use((d) =>
            d.insert(users).values({
              id: JUNIOR_PEER_USER_ID,
              name: '其他部门成员',
              email: 'other-dept@example.test',
              departmentId: DEPT_OTHER_ID,
            }),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({ roleId: role.id, userId: JUNIOR_PEER_USER_ID }),
          )
          const result = yield* Effect.exit(updateRole({ id: role.id, dataScope: 'DEPT_ONLY' }))
          assert.equal(extractErrorCode(result), 'DATA_SCOPE_DENIED')
          const [stored] = yield* db.use((d) =>
            d.select({ scope: roles.dataScope }).from(roles).where(eq(roles.id, role.id)),
          )
          assert.equal(stored?.scope, 'SELF_ONLY')
        }),
      )
      assert.isTrue(Exit.isSuccess(exit))
    }),
  )

  it.effect('混合数据范围仅允许在已授权的子树内创建子部门', () =>
    Effect.gen(function* () {
      const actor = {
        ...makeDeptTreeAdminActor(),
        visibleDepartmentIds: [DEPT_ENGINEERING_ID, DEPT_OTHER_ID],
      }
      const input = { code: 'CHILD_SCOPE', name: '子部门', status: 'active' as const, sortOrder: 0 }
      const denied = yield* runAs(actor, createDepartment({ ...input, parentId: DEPT_OTHER_ID }))
      assert.equal(extractErrorCode(denied), 'DATA_SCOPE_DENIED')
      const allowed = yield* runAs(
        actor,
        createDepartment({ ...input, parentId: DEPT_ENGINEERING_ID }),
      )
      assert.isTrue(Exit.isSuccess(allowed))
    }),
  )

  it.effect('禁止非超管给自己分配角色', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        assignUserRoles({ id: MEMBER_ID, roleIds: [ADMIN_ROLE_ID] }),
      )
      assert.strictEqual(extractErrorCode(exit), 'FORBIDDEN')
    }),
  )

  it.effect('禁止非超管创建带有越权角色或无归属部门的用户', () =>
    Effect.gen(function* () {
      const badRoleExit = yield* runAsDeptAdmin(
        createUser({
          name: '越权新用户',
          email: 'escalate@verluma.dev',
          username: 'escalate_probe',
          password: 'Password123!',
          mustChangePassword: true,
          departmentId: DEPT_ENGINEERING_ID,
          status: 'active',
          roleIds: [ADMIN_ROLE_ID],
        }),
      )
      assert.strictEqual(extractErrorCode(badRoleExit), 'FORBIDDEN')

      const noDeptExit = yield* runAsDeptAdmin(
        createUser({
          name: '无部门用户',
          email: 'nodept@verluma.dev',
          username: 'nodept_probe',
          password: 'Password123!',
          mustChangePassword: true,
          departmentId: null,
          status: 'active',
          roleIds: [],
        }),
      )
      assert.strictEqual(extractErrorCode(noDeptExit), 'DATA_SCOPE_DENIED')
    }),
  )

  it.effect('禁止非超管修改超级管理员或将用户调动到越权部门', () =>
    Effect.gen(function* () {
      const editSuperExit = yield* runAsDeptAdmin(
        updateUser({ id: SUPER_ADMIN_ID, status: 'disabled' }),
      )
      assert.strictEqual(extractErrorCode(editSuperExit), 'FORBIDDEN')

      const crossDeptExit = yield* runAsDeptAdmin(
        updateUser({ id: MEMBER_ID, departmentId: DEPT_OTHER_ID }),
      )
      assert.strictEqual(extractErrorCode(crossDeptExit), 'DATA_SCOPE_DENIED')
    }),
  )

  it.effect('禁止非超管创建超范围角色或修改系统内置角色', () =>
    Effect.gen(function* () {
      const overScopeExit = yield* runAsDeptAdmin(
        createRole({
          code: 'over_scope_role',
          name: '越权角色',
          dataScope: 'ALL',
          permissions: ['user:read'],
          customDepartmentIds: [],
          status: 'active',
        }),
      )
      assert.strictEqual(extractErrorCode(overScopeExit), 'FORBIDDEN')

      const overPermExit = yield* runAsDeptAdmin(
        createRole({
          code: 'over_perm_role',
          name: '越权权限角色',
          dataScope: 'DEPT_ONLY',
          permissions: ['dict:write'],
          customDepartmentIds: [],
          status: 'active',
        }),
      )
      assert.strictEqual(extractErrorCode(overPermExit), 'FORBIDDEN')

      const editBuiltinExit = yield* runAsDeptAdmin(
        updateRole({ id: DEPT_MANAGER_ROLE_ID, name: '篡改内置角色' }),
      )
      assert.strictEqual(extractErrorCode(editBuiltinExit), 'FORBIDDEN')
    }),
  )

  it.effect('禁止非超管禁用或清空同部门更高权非超管用户的角色（双向防越级）', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          // 在同部门插入一名非超管但持有更高数据范围与权限点（dept_manager）的用户
          yield* db.use((d) =>
            d.insert(users).values({
              id: HIGHER_PEER_USER_ID,
              name: '同部门高权主管',
              email: 'senior-peer@verluma.dev',
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              isSuperAdmin: false,
            }),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: HIGHER_PEER_USER_ID,
              roleId: DEPT_MANAGER_ROLE_ID,
            }),
          )

          const disableExit = yield* Effect.exit(
            updateUser({ id: HIGHER_PEER_USER_ID, status: 'disabled' }),
          )
          const stripRolesExit = yield* Effect.exit(
            assignUserRoles({ id: HIGHER_PEER_USER_ID, roleIds: [] }),
          )

          return {
            disableCode: extractErrorCode(disableExit),
            stripRolesCode: extractErrorCode(stripRolesExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        disableCode: 'FORBIDDEN',
        stripRolesCode: 'FORBIDDEN',
      })
    }),
  )

  it.effect('禁止非超管踢出超管或同部门更高权用户的在线会话，允许踢出同部门低权用户会话', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const expiresAt = Temporal.Instant.fromEpochMilliseconds(
            (yield* Clock.currentTimeMillis) + 3_600_000,
          )

          yield* db.use((d) =>
            d.insert(users).values([
              {
                id: HIGHER_PEER_USER_ID,
                name: '同部门高权主管',
                email: 'senior-session@verluma.dev',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: JUNIOR_PEER_USER_ID,
                name: '同部门普通成员',
                email: 'junior-session@verluma.dev',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
            ]),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values([
              { userId: HIGHER_PEER_USER_ID, roleId: DEPT_MANAGER_ROLE_ID },
              // 普通成员角色含 dict:read 等基础权限；先给无角色低权成员测试放行，再对比高权主管拦截
            ]),
          )
          yield* db.use((d) =>
            d.insert(sessions).values([
              {
                id: SUPER_SESSION_ID,
                token: 'tok-super-session',
                userId: SUPER_ADMIN_ID,
                expiresAt: instantToDate(expiresAt),
              },
              {
                id: HIGHER_SESSION_ID,
                token: 'tok-higher-session',
                userId: HIGHER_PEER_USER_ID,
                expiresAt: instantToDate(expiresAt),
              },
              {
                id: JUNIOR_SESSION_ID,
                token: 'tok-junior-session',
                userId: JUNIOR_PEER_USER_ID,
                expiresAt: instantToDate(expiresAt),
              },
            ]),
          )

          const revokeSuperExit = yield* Effect.exit(revokeOnlineSession(SUPER_SESSION_ID))
          const revokeHigherExit = yield* Effect.exit(revokeOnlineSession(HIGHER_SESSION_ID))
          const revokeJuniorExit = yield* Effect.exit(revokeOnlineSession(JUNIOR_SESSION_ID))

          return {
            revokeSuperCode: extractErrorCode(revokeSuperExit),
            revokeHigherCode: extractErrorCode(revokeHigherExit),
            revokeJuniorOk: Exit.isSuccess(revokeJuniorExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        revokeSuperCode: 'FORBIDDEN',
        revokeHigherCode: 'FORBIDDEN',
        revokeJuniorOk: true,
      })
    }),
  )

  it.effect('禁止禁用自己、禁止删除超自身范围自定义角色、禁止缺读权限发起越权导出', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const higherRoleId = '0195b4e2-0000-7000-8000-000000000199'
          yield* db.use((d) =>
            d.insert(roles).values({
              id: higherRoleId,
              code: 'custom_global_auditor',
              name: '自定义全局审计角色',
              dataScope: 'ALL',
              permissions: ['audit:read'],
              isSystem: false,
              status: 'active',
            }),
          )

          const selfDisableExit = yield* Effect.exit(
            updateUser({ id: MEMBER_ID, status: 'disabled' }),
          )
          const deleteHigherRoleExit = yield* Effect.exit(removeRole(higherRoleId))
          // 部门管理员仅持有 user/role/session 权限，不含 param:read，发起 params 导出必须被拒
          const exportParamsExit = yield* Effect.exit(
            createExportJob({ jobType: 'params', format: 'csv' }),
          )

          return {
            selfDisableCode: extractErrorCode(selfDisableExit),
            deleteHigherRoleCode: extractErrorCode(deleteHigherRoleExit),
            exportParamsCode: extractErrorCode(exportParamsExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        selfDisableCode: 'FORBIDDEN',
        deleteHigherRoleCode: 'FORBIDDEN',
        exportParamsCode: 'FORBIDDEN',
      })
    }),
  )

  it.effect('禁止通过管理员重置密码入口重置自身密码（含超级管理员自身）', () =>
    Effect.gen(function* () {
      const deptAdminExit = yield* runAsDeptAdmin(
        resetUserPassword({
          id: MEMBER_ID,
          newPassword: 'Password123!',
          mustChangePassword: true,
        }),
      )
      assert.strictEqual(extractErrorCode(deptAdminExit), 'FORBIDDEN')

      const superAdminExit = yield* runAsSuperAdmin(
        resetUserPassword({
          id: SUPER_ADMIN_ID,
          newPassword: 'Password123!',
          mustChangePassword: true,
        }),
      )
      assert.strictEqual(extractErrorCode(superAdminExit), 'FORBIDDEN')
    }),
  )

  it.effect('CUSTOM 角色授予与目标用户操作按可见部门范围 fail-closed', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(roles).values([
              {
                id: CUSTOM_OUT_SCOPE_ROLE_ID,
                code: 'custom_out_scope_probe',
                name: '范围外自定义角色',
                dataScope: 'CUSTOM',
                permissions: ['user:read'],
                isSystem: false,
                status: 'active',
              },
              {
                id: ASSIGNABLE_ROLE_ID,
                code: 'assignable_probe_role',
                name: '可分配探针角色',
                dataScope: 'DEPT_ONLY',
                permissions: ['user:read'],
                isSystem: false,
                status: 'active',
              },
            ]),
          )
          yield* db.use((d) =>
            d.insert(roleDepartments).values({
              roleId: CUSTOM_OUT_SCOPE_ROLE_ID,
              departmentId: DEPT_OTHER_ID,
            }),
          )
          yield* db.use((d) =>
            d.insert(users).values({
              id: CUSTOM_TARGET_USER_ID,
              name: '越权自定义目标用户',
              email: 'custom-target@verluma.dev',
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              isSuperAdmin: false,
            }),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: CUSTOM_TARGET_USER_ID,
              roleId: CUSTOM_OUT_SCOPE_ROLE_ID,
            }),
          )

          const grantCreateExit = yield* Effect.exit(
            createUser({
              name: '越权自定义新用户',
              email: 'custom-create-probe@verluma.dev',
              username: 'custom_create_probe',
              password: 'Password123!',
              mustChangePassword: true,
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              roleIds: [CUSTOM_OUT_SCOPE_ROLE_ID],
            }),
          )
          const grantAssignExit = yield* Effect.exit(
            assignUserRoles({ id: CUSTOM_TARGET_USER_ID, roleIds: [CUSTOM_OUT_SCOPE_ROLE_ID] }),
          )
          const resetExit = yield* Effect.exit(
            resetUserPassword({
              id: CUSTOM_TARGET_USER_ID,
              newPassword: 'Password123!',
              mustChangePassword: true,
            }),
          )
          const removeExit = yield* Effect.exit(removeUser(CUSTOM_TARGET_USER_ID))
          const assignMemberExit = yield* Effect.exit(
            assignRoleMembers({ id: ASSIGNABLE_ROLE_ID, userIds: [CUSTOM_TARGET_USER_ID] }),
          )
          const removeMemberExit = yield* Effect.exit(
            removeRoleMembers({ id: ASSIGNABLE_ROLE_ID, userIds: [CUSTOM_TARGET_USER_ID] }),
          )

          return {
            grantCreateCode: extractErrorCode(grantCreateExit),
            grantAssignCode: extractErrorCode(grantAssignExit),
            resetCode: extractErrorCode(resetExit),
            removeCode: extractErrorCode(removeExit),
            assignMemberCode: extractErrorCode(assignMemberExit),
            removeMemberCode: extractErrorCode(removeMemberExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        grantCreateCode: 'FORBIDDEN',
        grantAssignCode: 'FORBIDDEN',
        resetCode: 'FORBIDDEN',
        removeCode: 'FORBIDDEN',
        assignMemberCode: 'FORBIDDEN',
        removeMemberCode: 'FORBIDDEN',
      })
    }),
  )

  it.effect('软删除用户不再阻塞角色/部门删除，活跃 CUSTOM 角色仍阻塞部门删除', () =>
    Effect.gen(function* () {
      const exit = yield* runAsSuperAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const now = Temporal.Instant.fromEpochMilliseconds(yield* Clock.currentTimeMillis)
          yield* db.use((d) =>
            d.insert(roles).values([
              {
                id: SOFT_DELETED_ROLE_ID,
                code: 'soft_deleted_blocker_role',
                name: '软删阻塞探针角色',
                dataScope: 'DEPT_ONLY',
                permissions: [],
                isSystem: false,
                status: 'active',
              },
              {
                id: CUSTOM_BLOCK_ROLE_ID,
                code: 'active_custom_blocker_role',
                name: '活跃自定义阻塞角色',
                dataScope: 'CUSTOM',
                permissions: [],
                isSystem: false,
                status: 'active',
              },
            ]),
          )
          yield* db.use((d) =>
            d.insert(departments).values([
              {
                id: SOFT_DELETED_DEPT_ID,
                parentId: DEPT_OTHER_ID,
                code: 'SOFT_DELETED_DEPT',
                name: '软删成员部门',
                ancestors: `/${DEPT_OTHER_ID}`,
                sortOrder: 50,
                status: 'active',
              },
              {
                id: CUSTOM_BLOCK_DEPT_ID,
                parentId: DEPT_OTHER_ID,
                code: 'CUSTOM_BLOCK_DEPT',
                name: '自定义引用部门',
                ancestors: `/${DEPT_OTHER_ID}`,
                sortOrder: 51,
                status: 'active',
              },
            ]),
          )
          yield* db.use((d) =>
            d.insert(users).values({
              id: SOFT_DELETED_USER_ID,
              name: '软删除成员',
              email: 'soft-deleted-user@verluma.dev',
              departmentId: SOFT_DELETED_DEPT_ID,
              status: 'active',
              isSuperAdmin: false,
            }),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: SOFT_DELETED_USER_ID,
              roleId: SOFT_DELETED_ROLE_ID,
            }),
          )
          yield* db.use((d) =>
            d.insert(roleDepartments).values({
              roleId: CUSTOM_BLOCK_ROLE_ID,
              departmentId: CUSTOM_BLOCK_DEPT_ID,
            }),
          )
          // 模拟历史软删除残留：仅置 deletedAt，不清理 user_roles，验证不再阻塞角色删除
          yield* db.use((d) =>
            d
              .update(users)
              .set({ deletedAt: instantToDate(now), status: 'disabled' })
              .where(eq(users.id, SOFT_DELETED_USER_ID)),
          )

          const removeRoleExit = yield* Effect.exit(removeRole(SOFT_DELETED_ROLE_ID))
          const removeDeptExit = yield* Effect.exit(removeDepartment(SOFT_DELETED_DEPT_ID))
          const removeCustomDeptExit = yield* Effect.exit(removeDepartment(CUSTOM_BLOCK_DEPT_ID))

          return {
            removeRoleCode: extractErrorCode(removeRoleExit),
            removeDeptCode: extractErrorCode(removeDeptExit),
            removeCustomDeptCode: extractErrorCode(removeCustomDeptExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        removeRoleCode: null,
        removeDeptCode: null,
        removeCustomDeptCode: 'DEPENDENCY_IN_USE',
      })
    }),
  )

  it.effect('部门列表仅对本部门展示负责人，数据范围外负责人信息脱敏', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .update(departments)
              .set({ leaderUserId: MEMBER_ID })
              .where(eq(departments.id, DEPT_ENGINEERING_ID)),
          )
          return yield* listDepartments({})
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      const ownDept = value?.items.find((dept) => dept.id === DEPT_ENGINEERING_ID)
      const outOfScopeDept = value?.items.find((dept) => dept.id === DEPT_OTHER_ID)
      assert.strictEqual(ownDept?.leaderUserId, MEMBER_ID)
      assert.strictEqual(ownDept?.leaderUserName, '研发成员')
      assert.strictEqual(outOfScopeDept?.leaderUserId, null)
      assert.strictEqual(outOfScopeDept?.leaderUserName, null)
    }),
  )

  it.effect('跨数据范围设置部门负责人一律拒绝', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptTreeAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(users).values({
              id: OUT_OF_SCOPE_LEADER_ID,
              name: '范围外负责人',
              email: 'out-scope-leader@verluma.dev',
              departmentId: DEPT_OTHER_ID,
              status: 'active',
              isSuperAdmin: false,
            }),
          )

          const createExit = yield* Effect.exit(
            createDepartment({
              parentId: DEPT_ENGINEERING_ID,
              code: 'cross_scope_leader_probe',
              name: '跨范围负责人部门',
              sortOrder: 60,
              status: 'active',
              leaderUserId: OUT_OF_SCOPE_LEADER_ID,
            }),
          )
          const updateExit = yield* Effect.exit(
            updateDepartment({ id: DEPT_ENGINEERING_ID, leaderUserId: OUT_OF_SCOPE_LEADER_ID }),
          )

          return {
            createCode: extractErrorCode(createExit),
            updateCode: extractErrorCode(updateExit),
          }
        }),
      )

      const value = Exit.isSuccess(exit) ? exit.value : null
      assert.deepStrictEqual(value, {
        createCode: 'DATA_SCOPE_DENIED',
        updateCode: 'DATA_SCOPE_DENIED',
      })
    }),
  )

  it.effect(
    'DEPT_AND_CHILDREN + CUSTOM 组合端到端防提权与双向防越级（users / roles / sessions 全入口）',
    () => {
      const DEPT_A_ID = '0195b4e2-0000-7000-8000-000000000801'
      const DEPT_A1_ID = '0195b4e2-0000-7000-8000-000000000802'
      const DEPT_X_ID = '0195b4e2-0000-7000-8000-000000000803'
      const DEPT_X1_ID = '0195b4e2-0000-7000-8000-000000000804'
      const DEPT_LEAF_X_ID = '0195b4e2-0000-7000-8000-000000000805'
      const ROLE_TREE_ID = '0195b4e2-0000-7000-8000-000000000811'
      const ROLE_CUSTOM_X_ID = '0195b4e2-0000-7000-8000-000000000812'
      const ROLE_GRANT_TREE_ID = '0195b4e2-0000-7000-8000-000000000813'
      const ROLE_DEPT_ONLY_ID = '0195b4e2-0000-7000-8000-000000000814'
      const ROLE_SELF_ONLY_ID = '0195b4e2-0000-7000-8000-000000000815'
      const ROLE_UPGRADE_PROBE_ID = '0195b4e2-0000-7000-8000-000000000816'
      const ACTOR_A_ID = '0195b4e2-0000-7000-8000-000000000821'
      const USER_B_DX_PLAIN_ID = '0195b4e2-0000-7000-8000-000000000822'
      const USER_B_DX_TREE_ID = '0195b4e2-0000-7000-8000-000000000823'
      const USER_B_LEAF_TREE_ID = '0195b4e2-0000-7000-8000-000000000824'
      const USER_B_DA1_TREE_ID = '0195b4e2-0000-7000-8000-000000000825'
      const USER_B_DA1_PLAIN_ID = '0195b4e2-0000-7000-8000-000000000826'
      const SESS_DX_TREE_ID = '0195b4e2-0000-7000-8000-000000000831'
      const SESS_LEAF_TREE_ID = '0195b4e2-0000-7000-8000-000000000832'
      const SESS_DA1_TREE_ID = '0195b4e2-0000-7000-8000-000000000833'

      const testLayer = Layer.mergeAll(
        harness.dbLayer,
        AuthzService.layer,
        AuditService.layerStub(),
        HatchetService.layerStub(),
      )

      return Effect.gen(function* () {
        const exit = yield* Effect.exit(
          harness
            .runInRollbackTx(() =>
              Effect.gen(function* () {
                const db = yield* DbService
                const expiresAt = Temporal.Instant.fromEpochMilliseconds(
                  (yield* Clock.currentTimeMillis) + 3_600_000,
                )

                // 构造两棵独立子树 D_A -> D_A1、D_X -> D_X1 与无子部门叶节点 D_LEAF_X
                yield* db.use((d) =>
                  d.insert(departments).values([
                    {
                      id: DEPT_A_ID,
                      parentId: DEPT_OTHER_ID,
                      code: 'MIX_DEPT_A',
                      name: '事业部A',
                      ancestors: `/${DEPT_OTHER_ID}`,
                      sortOrder: 70,
                      status: 'active',
                    },
                    {
                      id: DEPT_A1_ID,
                      parentId: DEPT_A_ID,
                      code: 'MIX_DEPT_A1',
                      name: '事业部A子组',
                      ancestors: `/${DEPT_OTHER_ID}/${DEPT_A_ID}`,
                      sortOrder: 71,
                      status: 'active',
                    },
                    {
                      id: DEPT_X_ID,
                      parentId: DEPT_OTHER_ID,
                      code: 'MIX_DEPT_X',
                      name: '事业部X',
                      ancestors: `/${DEPT_OTHER_ID}`,
                      sortOrder: 72,
                      status: 'active',
                    },
                    {
                      id: DEPT_X1_ID,
                      parentId: DEPT_X_ID,
                      code: 'MIX_DEPT_X1',
                      name: '事业部X子组',
                      ancestors: `/${DEPT_OTHER_ID}/${DEPT_X_ID}`,
                      sortOrder: 73,
                      status: 'active',
                    },
                    {
                      id: DEPT_LEAF_X_ID,
                      parentId: DEPT_OTHER_ID,
                      code: 'MIX_DEPT_LEAF_X',
                      name: '无子部门叶节点X',
                      ancestors: `/${DEPT_OTHER_ID}`,
                      sortOrder: 74,
                      status: 'active',
                    },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(roles).values([
                    {
                      id: ROLE_TREE_ID,
                      code: 'mix_actor_tree',
                      name: '操作者子树主管角色',
                      dataScope: 'DEPT_AND_CHILDREN',
                      permissions: [
                        'user:read',
                        'user:write',
                        'role:read',
                        'role:write',
                        'session:revoke',
                      ],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_CUSTOM_X_ID,
                      code: 'mix_actor_custom_x',
                      name: '操作者跨部门自定义角色',
                      dataScope: 'CUSTOM',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_GRANT_TREE_ID,
                      code: 'mix_grant_tree',
                      name: '待授予子树角色',
                      dataScope: 'DEPT_AND_CHILDREN',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_DEPT_ONLY_ID,
                      code: 'mix_grant_dept_only',
                      name: '待授予单部门角色',
                      dataScope: 'DEPT_ONLY',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_SELF_ONLY_ID,
                      code: 'mix_grant_self_only',
                      name: '待授予仅本人角色',
                      dataScope: 'SELF_ONLY',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_UPGRADE_PROBE_ID,
                      code: 'mix_upgrade_probe',
                      name: '待升级探针角色',
                      dataScope: 'DEPT_ONLY',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(roleDepartments).values([
                    { roleId: ROLE_CUSTOM_X_ID, departmentId: DEPT_X_ID },
                    { roleId: ROLE_CUSTOM_X_ID, departmentId: DEPT_LEAF_X_ID },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(users).values([
                    {
                      id: ACTOR_A_ID,
                      name: '复合范围操作者A',
                      email: 'mix-actor-a@verluma.dev',
                      departmentId: DEPT_A_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                    {
                      id: USER_B_DX_PLAIN_ID,
                      name: 'DX普通成员',
                      email: 'mix-dx-plain@verluma.dev',
                      departmentId: DEPT_X_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                    {
                      id: USER_B_DX_TREE_ID,
                      name: 'DX子树主管',
                      email: 'mix-dx-tree@verluma.dev',
                      departmentId: DEPT_X_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                    {
                      id: USER_B_LEAF_TREE_ID,
                      name: '叶节点X子树主管',
                      email: 'mix-leaf-tree@verluma.dev',
                      departmentId: DEPT_LEAF_X_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                    {
                      id: USER_B_DA1_TREE_ID,
                      name: 'DA1子树主管',
                      email: 'mix-da1-tree@verluma.dev',
                      departmentId: DEPT_A1_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                    {
                      id: USER_B_DA1_PLAIN_ID,
                      name: 'DA1普通成员',
                      email: 'mix-da1-plain@verluma.dev',
                      departmentId: DEPT_A1_ID,
                      status: 'active',
                      isSuperAdmin: false,
                    },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(userRoles).values([
                    { userId: ACTOR_A_ID, roleId: ROLE_TREE_ID },
                    { userId: ACTOR_A_ID, roleId: ROLE_CUSTOM_X_ID },
                    { userId: USER_B_DX_PLAIN_ID, roleId: ROLE_UPGRADE_PROBE_ID },
                    { userId: USER_B_DX_TREE_ID, roleId: ROLE_GRANT_TREE_ID },
                    { userId: USER_B_LEAF_TREE_ID, roleId: ROLE_GRANT_TREE_ID },
                    { userId: USER_B_DA1_TREE_ID, roleId: ROLE_GRANT_TREE_ID },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(sessions).values([
                    {
                      id: SESS_DX_TREE_ID,
                      token: 'tok-mix-dx-tree',
                      userId: USER_B_DX_TREE_ID,
                      expiresAt: instantToDate(expiresAt),
                    },
                    {
                      id: SESS_LEAF_TREE_ID,
                      token: 'tok-mix-leaf-tree',
                      userId: USER_B_LEAF_TREE_ID,
                      expiresAt: instantToDate(expiresAt),
                    },
                    {
                      id: SESS_DA1_TREE_ID,
                      token: 'tok-mix-da1-tree',
                      userId: USER_B_DA1_TREE_ID,
                      expiresAt: instantToDate(expiresAt),
                    },
                  ]),
                )

                // 通过真实 loadPrincipalFromDb 加载操作者 A，验证全链路行为
                const loadedActor = yield* loadPrincipalFromDb(ACTOR_A_ID)
                assert.isNotNull(loadedActor)
                const actorA = loadedActor!

                const runAsActorA = <A>(
                  eff: Effect.Effect<
                    A,
                    AppError,
                    DbService | AuthzService | AuditService | HatchetService | CurrentActor
                  >,
                ) =>
                  Effect.exit(
                    eff.pipe(
                      Effect.provideService(CurrentRequestContext, makeContext(actorA)),
                      Effect.provideService(CurrentActor, actorA),
                    ),
                  )

                // 1) 防提权链：向仅经由 CUSTOM 可见的 D_X / D_LEAF_X 授予 DEPT_AND_CHILDREN 必须全入口拒绝
                const createTreeInDx = yield* runAsActorA(
                  createUser({
                    name: 'DX越权子树新用户',
                    email: 'mix-create-dx-tree@verluma.dev',
                    username: 'mix_create_dx_tree',
                    password: 'Password123!',
                    mustChangePassword: true,
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    roleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const createTreeInLeaf = yield* runAsActorA(
                  createUser({
                    name: '叶节点越权子树新用户',
                    email: 'mix-create-leaf-tree@verluma.dev',
                    username: 'mix_create_leaf_tree',
                    password: 'Password123!',
                    mustChangePassword: true,
                    departmentId: DEPT_LEAF_X_ID,
                    status: 'active',
                    roleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const assignTreeToDx = yield* runAsActorA(
                  assignUserRoles({ id: USER_B_DX_PLAIN_ID, roleIds: [ROLE_GRANT_TREE_ID] }),
                )
                const assignMemberTreeToDx = yield* runAsActorA(
                  assignRoleMembers({ id: ROLE_GRANT_TREE_ID, userIds: [USER_B_DX_PLAIN_ID] }),
                )
                // 间接提权链：把持有 DEPT_AND_CHILDREN 的子树成员或操作者自身调入 D_X，以及把 D_X 成员的角色升级为 DEPT_AND_CHILDREN
                const moveSubtreeUserToDx = yield* runAsActorA(
                  updateUser({ id: USER_B_DA1_TREE_ID, departmentId: DEPT_X_ID }),
                )
                const moveSelfToDx = yield* runAsActorA(
                  updateUser({ id: ACTOR_A_ID, departmentId: DEPT_X_ID }),
                )
                const upgradeRoleWithDxMember = yield* runAsActorA(
                  updateRole({ id: ROLE_UPGRADE_PROBE_ID, dataScope: 'DEPT_AND_CHILDREN' }),
                )

                // 正例：向 D_X 授予 DEPT_ONLY / SELF_ONLY / 范围内 CUSTOM，向子树内 D_A1 授予 DEPT_AND_CHILDREN 均放行
                const createDeptOnlyInDx = yield* runAsActorA(
                  createUser({
                    name: 'DX合法单部门用户',
                    email: 'mix-create-dx-deptonly@verluma.dev',
                    username: 'mix_create_dx_deptonly',
                    password: 'Password123!',
                    mustChangePassword: true,
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    roleIds: [ROLE_DEPT_ONLY_ID, ROLE_SELF_ONLY_ID, ROLE_CUSTOM_X_ID],
                  }),
                )
                const createTreeInDa1 = yield* runAsActorA(
                  createUser({
                    name: 'DA1合法子树用户',
                    email: 'mix-create-da1-tree@verluma.dev',
                    username: 'mix_create_da1_tree',
                    password: 'Password123!',
                    mustChangePassword: true,
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    roleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const assignMemberTreeToDa1 = yield* runAsActorA(
                  assignRoleMembers({ id: ROLE_GRANT_TREE_ID, userIds: [USER_B_DA1_PLAIN_ID] }),
                )

                // 2) 双向防越级链：管理 D_X / D_LEAF_X 中已持有 DEPT_AND_CHILDREN 的用户必须全入口拒绝
                const resetDxTreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_DX_TREE_ID,
                    newPassword: 'Password123!',
                    mustChangePassword: true,
                  }),
                )
                const disableDxTree = yield* runAsActorA(
                  updateUser({ id: USER_B_DX_TREE_ID, status: 'disabled' }),
                )
                const removeDxTree = yield* runAsActorA(removeUser(USER_B_DX_TREE_ID))
                const batchDisableDxTree = yield* runAsActorA(
                  batchUpdateUserStatus({ ids: [USER_B_DX_TREE_ID], status: 'disabled' }),
                )
                const batchRemoveDxTree = yield* runAsActorA(
                  batchRemoveUsers({ ids: [USER_B_DX_TREE_ID] }),
                )
                const stripDxTreeRoles = yield* runAsActorA(
                  assignUserRoles({ id: USER_B_DX_TREE_ID, roleIds: [] }),
                )
                const removeDxTreeRoleMember = yield* runAsActorA(
                  removeRoleMembers({ id: ROLE_GRANT_TREE_ID, userIds: [USER_B_DX_TREE_ID] }),
                )
                const revokeDxTreeSess = yield* runAsActorA(revokeOnlineSession(SESS_DX_TREE_ID))
                const revokeLeafTreeSess = yield* runAsActorA(
                  revokeOnlineSession(SESS_LEAF_TREE_ID),
                )
                const resetLeafTreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_LEAF_TREE_ID,
                    newPassword: 'Password123!',
                    mustChangePassword: true,
                  }),
                )

                // 正例：管理操作者自身子树内（D_A1）持有 DEPT_AND_CHILDREN 且权限为子集的用户放行
                // 先测试踢出会话再重置密码（resetUserPassword 会顺带撤销该用户全部活跃会话）
                const revokeDa1TreeSess = yield* runAsActorA(revokeOnlineSession(SESS_DA1_TREE_ID))
                const resetDa1TreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_DA1_TREE_ID,
                    newPassword: 'Password123!',
                    mustChangePassword: true,
                  }),
                )

                return {
                  createTreeInDx: extractErrorCode(createTreeInDx),
                  createTreeInLeaf: extractErrorCode(createTreeInLeaf),
                  assignTreeToDx: extractErrorCode(assignTreeToDx),
                  assignMemberTreeToDx: extractErrorCode(assignMemberTreeToDx),
                  moveSubtreeUserToDx: extractErrorCode(moveSubtreeUserToDx),
                  moveSelfToDx: extractErrorCode(moveSelfToDx),
                  upgradeRoleWithDxMember: extractErrorCode(upgradeRoleWithDxMember),
                  createDeptOnlyInDxOk: Exit.isSuccess(createDeptOnlyInDx),
                  createTreeInDa1Ok: Exit.isSuccess(createTreeInDa1),
                  assignMemberTreeToDa1Ok: Exit.isSuccess(assignMemberTreeToDa1),
                  resetDxTreePwd: extractErrorCode(resetDxTreePwd),
                  disableDxTree: extractErrorCode(disableDxTree),
                  removeDxTree: extractErrorCode(removeDxTree),
                  batchDisableDxTree: extractErrorCode(batchDisableDxTree),
                  batchRemoveDxTree: extractErrorCode(batchRemoveDxTree),
                  stripDxTreeRoles: extractErrorCode(stripDxTreeRoles),
                  removeDxTreeRoleMember: extractErrorCode(removeDxTreeRoleMember),
                  revokeDxTreeSess: extractErrorCode(revokeDxTreeSess),
                  revokeLeafTreeSess: extractErrorCode(revokeLeafTreeSess),
                  resetLeafTreePwd: extractErrorCode(resetLeafTreePwd),
                  resetDa1TreePwdOk: Exit.isSuccess(resetDa1TreePwd),
                  revokeDa1TreeSessOk: Exit.isSuccess(revokeDa1TreeSess),
                }
              }),
            )
            .pipe(Effect.provide(testLayer)),
        )

        const value = Exit.isSuccess(exit) ? exit.value : null
        assert.deepStrictEqual(value, {
          createTreeInDx: 'FORBIDDEN',
          createTreeInLeaf: 'FORBIDDEN',
          assignTreeToDx: 'FORBIDDEN',
          assignMemberTreeToDx: 'FORBIDDEN',
          moveSubtreeUserToDx: 'FORBIDDEN',
          moveSelfToDx: 'FORBIDDEN',
          upgradeRoleWithDxMember: 'FORBIDDEN',
          createDeptOnlyInDxOk: true,
          createTreeInDa1Ok: true,
          assignMemberTreeToDa1Ok: true,
          resetDxTreePwd: 'FORBIDDEN',
          disableDxTree: 'FORBIDDEN',
          removeDxTree: 'FORBIDDEN',
          batchDisableDxTree: 'FORBIDDEN',
          batchRemoveDxTree: 'FORBIDDEN',
          stripDxTreeRoles: 'FORBIDDEN',
          removeDxTreeRoleMember: 'FORBIDDEN',
          revokeDxTreeSess: 'FORBIDDEN',
          revokeLeafTreeSess: 'FORBIDDEN',
          resetLeafTreePwd: 'FORBIDDEN',
          resetDa1TreePwdOk: true,
          revokeDa1TreeSessOk: true,
        })
      })
    },
  )
})
