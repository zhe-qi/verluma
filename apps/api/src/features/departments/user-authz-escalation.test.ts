import { assert, describe, it } from '@effect/vitest'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Clock, Effect, Exit, Layer } from 'effect'
import { beforeAll } from 'vitest'

import { createExportJob } from '#features/exports/service'
import {
  assignRoleMembers,
  createRole,
  removeRole,
  removeRoleMembers,
  updateRole,
} from '#features/roles/service'
import {
  assignUserRoles,
  batchRemoveUsers,
  batchUpdateUserStatus,
  createUser,
  getUserById,
  listUsers,
  removeUser,
  resetUserPassword,
  revokeUserSession,
  updateUser,
} from '#features/users/service'
import { type AuditService, type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { type HatchetService } from '#infra/hatchet.layer'
import { SessionStoreService } from '#infra/session-store'
import { type AppError } from '#shared/errors'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub, hatchetLayerStub } from '#testing/stubs/index'
import { insertTestUsers } from '#testing/user-membership'
import { AdminUserSchema } from '@verluma/contract'
import { instantToDate } from '@verluma/db/columns'
import {
  departmentLeaders,
  departments,
  roleDepartments,
  roles,
  userRoles,
  users,
  verifications,
} from '@verluma/db/schema'
import { seedDatabase } from '@verluma/db/seed'

import { createDepartment, listDepartments, removeDepartment, updateDepartment } from './service.ts'

const SUPER_ADMIN_ID = '0195b4e2-0000-7000-8000-000000000201'
const MEMBER_ID = '0195b4e2-0000-7000-8000-000000000202'
const DEPT_ENGINEERING_ID = '0195b4e2-0000-7000-8000-000000000002'
const DEPT_OTHER_ID = '0195b4e2-0000-7000-8000-000000000001'
const ADMIN_ROLE_ID = '0195b4e2-0000-7000-8000-000000000101'
const DEPT_MANAGER_ROLE_ID = '0195b4e2-0000-7000-8000-000000000102'
const TEST_DEPT_ADMIN_ROLE_ID = '0195b4e2-0000-7000-8000-000000000198'
const ACCOUNT_ROLE_ID = '0195b4e2-0000-7000-8000-000000000197'
const DEPT_ADMIN_PERMISSIONS = [
  'user:read',
  'user:write',
  'department:read',
  'department:write',
] as const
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

  function makeSuperAdminActor(): AuthenticatedUser {
    return {
      id: SUPER_ADMIN_ID,
      email: 'admin@verluma.dev',
      name: '系统超管',
      departmentId: DEPT_OTHER_ID,
      isSuperAdmin: true,
      isDisabled: false,
      roles: [
        {
          id: ADMIN_ROLE_ID,
          code: 'super_admin',
          permissions: [],
          dataScope: 'ALL',
          scopeOverrides: [],
          customDepartmentIds: [],
        },
      ],
    }
  }

  function makeDeptTreeAdminActor(): AuthenticatedUser {
    const actor = makeDeptAdminActor()
    return {
      ...actor,
      roles: [
        {
          ...actor.roles[0]!,
          dataScope: 'DEPT_AND_CHILDREN',
          subtreeDepartmentIds: [DEPT_ENGINEERING_ID],
        },
        actor.roles[1]!,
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

  function runAsSuperAdmin<A>(
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | SessionStoreService | CurrentActor
    >,
  ) {
    return runAs(makeSuperAdminActor(), effect)
  }

  function runAsDeptTreeAdmin<A>(
    effect: Effect.Effect<
      A,
      AppError,
      DbService | AuthzService | AuditService | HatchetService | SessionStoreService | CurrentActor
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

  it.effect('解除兼职时审计保留停用角色的各来源和状态，用户响应仍只展示生效授权', () =>
    Effect.gen(function* () {
      const records: AuditLogInput[] = []
      const exit = yield* runAsSuperAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const id = JUNIOR_PEER_USER_ID
          const departmentId = DEPT_ENGINEERING_ID
          const roleId = ASSIGNABLE_ROLE_ID
          yield* insertTestUsers({
            id,
            username: 'grant_history',
            name: '授权变动',
            departmentId: DEPT_OTHER_ID,
          })
          yield* updateUser({ id, addDepartmentIds: [departmentId] })
          yield* db.use((d) =>
            d.insert(roles).values({
              id: roleId,
              name: '已停用角色',
              code: 'disabled_role',
              status: 'disabled',
              permissions: ['user:read'],
            }),
          )
          const grant = { userId: id, departmentId, roleId }
          yield* db.use((d) =>
            d.insert(userRoles).values([
              grant,
              {
                ...grant,
                source: 'dingtalk',
                sourceId: 'rule-a',
                expiresAt: sql`now() + interval '1 hour'`,
              },
            ]),
          )
          const dto = AdminUserSchema.parse(
            yield* updateUser({ id, removeDepartmentIds: [departmentId] }).pipe(
              Effect.provide(auditLayerStub(records)),
            ),
          )
          assert.isEmpty(dto.roleBindings)
          assert.equal(yield* db.use((d) => d.$count(userRoles, eq(userRoles.userId, id))), 0)
        }),
      )
      assert.isTrue(Exit.isSuccess(exit))
      const entry = records.find((r) => r.action === 'user:update')
      const common = {
        roleId: ASSIGNABLE_ROLE_ID,
        departmentId: DEPT_ENGINEERING_ID,
        status: 'disabled',
        active: false,
      }
      assert.deepInclude(entry?.beforeSnapshot, {
        revokedRoleBindings: [
          { ...common, source: 'manual', sourceId: 'manual' },
          { ...common, source: 'dingtalk', sourceId: 'rule-a' },
        ],
      })
    }),
  )

  it.effect('只管理兼职部门时可增减本地授权，其他部门高权、外部授权与账号级操作独立', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const id = JUNIOR_PEER_USER_ID
          const departmentId = DEPT_ENGINEERING_ID
          const read = {
            page: 1,
            pageSize: 20,
            sortBy: 'createdAt',
            sortOrder: 'desc',
            keyword: 'part_time',
          } as const
          yield* insertTestUsers({
            id,
            username: 'part_time',
            name: '跨部门员工',
            departmentId: DEPT_OTHER_ID,
          })
          yield* db.use((d) =>
            d.insert(roles).values({
              id: ASSIGNABLE_ROLE_ID,
              code: 'part_reader',
              name: '兼职只读',
              dataScope: 'DEPT_ONLY',
              permissions: ['user:read'],
            }),
          )
          yield* db.use((d) =>
            d
              .insert(userRoles)
              .values({ userId: id, roleId: DEPT_MANAGER_ROLE_ID, departmentId: DEPT_OTHER_ID }),
          )
          assert.equal((yield* listUsers(read)).pagination.total, 0)
          const joined = AdminUserSchema.parse(
            yield* updateUser({ id, addDepartmentIds: [departmentId] }),
          )
          assert.isNull(joined.departmentId)
          assert.isNull(joined.departmentName)
          assert.deepEqual(joined.departmentIds, [departmentId])
          assert.deepEqual(
            joined.memberships.map((d) => d.id),
            [departmentId],
          )
          assert.isEmpty(joined.roleIds)
          assert.equal(
            (yield* listUsers({ ...read, departmentId: DEPT_OTHER_ID })).pagination.total,
            0,
          )
          assert.equal(
            (yield* listUsers({ ...read, roleId: DEPT_MANAGER_ROLE_ID })).pagination.total,
            0,
          )
          // 不得通过解除任职的校验错误推断不可见部门是否恰好是主部门。
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(updateUser({ id, removeDepartmentIds: [DEPT_OTHER_ID] })),
            ),
            'DATA_SCOPE_DENIED',
          )
          assert.equal(
            extractErrorCode(yield* Effect.exit(updateUser({ id, status: 'disabled' }))),
            'FORBIDDEN',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(
                updateUser({ id: SUPER_ADMIN_ID, addDepartmentIds: [departmentId] }),
              ),
            ),
            'FORBIDDEN',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(
                assignUserRoles({
                  id,
                  departmentId,
                  addRoleIds: [ADMIN_ROLE_ID],
                  removeRoleIds: [],
                }),
              ),
            ),
            'FORBIDDEN',
          )
          const grant = { userId: id, roleId: ASSIGNABLE_ROLE_ID, departmentId }
          yield* db.use((d) =>
            d.insert(userRoles).values({
              ...grant,
              source: 'dingtalk',
              sourceId: 'dept-reader',
              expiresAt: sql`now() + interval '1 hour'`,
            }),
          )
          const manual = AdminUserSchema.parse(
            yield* assignUserRoles({
              id,
              departmentId,
              addRoleIds: [ASSIGNABLE_ROLE_ID],
              removeRoleIds: [],
            }),
          )
          assert.deepEqual(manual.roleIds, [ASSIGNABLE_ROLE_ID])
          assert.sameMembers(
            manual.roleBindings.map((r) => r.source),
            ['dingtalk', 'manual'],
          )
          const page = yield* listUsers({ ...read, roleId: ASSIGNABLE_ROLE_ID })
          assert.equal(page.pagination.total, 1)
          assert.lengthOf(page.items, 1)
          assert.deepEqual(page.items[0], yield* getUserById(id))
          const unbound = AdminUserSchema.parse(
            yield* assignUserRoles({
              id,
              departmentId,
              addRoleIds: [],
              removeRoleIds: [ASSIGNABLE_ROLE_ID],
            }),
          )
          assert.deepEqual(
            unbound.roleBindings.map((r) => r.source),
            ['dingtalk'],
          )
          assert.deepEqual(yield* updateUser({ id, removeDepartmentIds: [departmentId] }), { id })
          assert.equal(extractErrorCode(yield* Effect.exit(getUserById(id))), 'DATA_SCOPE_DENIED')
          const principal = (yield* loadPrincipalFromDb(id, true))!
          assert.deepEqual(principal.departmentIds, [DEPT_OTHER_ID])
          assert.deepEqual(
            principal.roles.map((r) => r.id),
            [DEPT_MANAGER_ROLE_ID],
          )
          assert.equal(
            (yield* db.use((d) => d.select().from(userRoles).where(eq(userRoles.userId, id))))
              .length,
            1,
          )
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('任职不自动授予操作，账号级写入覆盖所有任职，切换主部门不迁移旧授权', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const id = JUNIOR_PEER_USER_ID
          const asAdmin = Effect.provideService(CurrentActor, makeSuperAdminActor())
          yield* insertTestUsers({
            id,
            username: 'primary_test',
            name: '主管员工',
            departmentId: DEPT_ENGINEERING_ID,
          })
          const joined = AdminUserSchema.parse(
            yield* updateUser({ id, addDepartmentIds: [DEPT_OTHER_ID] }).pipe(asAdmin),
          )
          assert.sameMembers(joined.departmentIds, [DEPT_ENGINEERING_ID, DEPT_OTHER_ID])
          assert.isEmpty((yield* loadPrincipalFromDb(id, true))!.roles)
          assert.equal(
            extractErrorCode(yield* Effect.exit(updateUser({ id, name: '越界改名' }))),
            'DATA_SCOPE_DENIED',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(batchUpdateUserStatus({ ids: [id], status: 'disabled' })),
            ),
            'DATA_SCOPE_DENIED',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(updateUser({ id, departmentId: null }).pipe(asAdmin)),
            ),
            'UNPROCESSABLE_ENTITY',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(
                updateUser({ id, removeDepartmentIds: [DEPT_ENGINEERING_ID] }).pipe(asAdmin),
              ),
            ),
            'UNPROCESSABLE_ENTITY',
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(
                assignUserRoles({ id, addRoleIds: [DEPT_MANAGER_ROLE_ID], removeRoleIds: [] }).pipe(
                  asAdmin,
                ),
              ),
            ),
            'FORBIDDEN',
          )
          yield* assignUserRoles({
            id,
            departmentId: DEPT_ENGINEERING_ID,
            addRoleIds: [DEPT_MANAGER_ROLE_ID],
            removeRoleIds: [],
          }).pipe(asAdmin)
          const switched = AdminUserSchema.parse(
            yield* updateUser({
              id,
              departmentId: DEPT_OTHER_ID,
              addDepartmentIds: [DEPT_ENGINEERING_ID],
            }).pipe(asAdmin),
          )
          assert.equal(switched.departmentId, DEPT_OTHER_ID)
          assert.deepEqual(
            switched.roleBindings.map((r) => r.departmentId),
            [DEPT_ENGINEERING_ID],
          )
          assert.equal(
            extractErrorCode(
              yield* Effect.exit(updateUser({ id, removeDepartmentIds: [DEPT_ENGINEERING_ID] })),
            ),
            'FORBIDDEN',
          )
          const cleared = AdminUserSchema.parse(
            yield* updateUser({
              id,
              departmentId: null,
              removeDepartmentIds: [DEPT_ENGINEERING_ID],
            }).pipe(asAdmin),
          )
          assert.isEmpty(cleared.memberships)
          assert.isEmpty(cleared.roleIds)
          assert.isNull(cleared.departmentId)
          assert.isEmpty(
            yield* db.use((d) => d.select().from(userRoles).where(eq(userRoles.userId, id))),
          )
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('新增全公司只读角色仅扩大读取，用户写入、角色授予和成员调整不能借用该范围', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(roles).values([
              {
                id: CUSTOM_OUT_SCOPE_ROLE_ID,
                code: 'reader',
                name: '跨部门读取',
                dataScope: 'ALL',
                permissions: ['user:read'],
              },
              {
                id: ASSIGNABLE_ROLE_ID,
                code: 'writer',
                name: '跨部门管理',
                dataScope: 'ALL',
                permissions: ['user:write'],
              },
              {
                id: CUSTOM_BLOCK_ROLE_ID,
                code: 'writer_override',
                name: '单项跨部门管理',
                dataScope: 'SELF_ONLY',
                permissions: ['user:write'],
                scopeOverrides: [
                  { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
                ],
              },
            ]),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({ userId: MEMBER_ID, roleId: CUSTOM_OUT_SCOPE_ROLE_ID }),
          )
          yield* insertTestUsers([
            {
              id: JUNIOR_PEER_USER_ID,
              username: 'local_user',
              name: '本部门',
              departmentId: DEPT_ENGINEERING_ID,
            },
            {
              id: CUSTOM_TARGET_USER_ID,
              username: 'outside_user',
              name: '部门外',
              departmentId: DEPT_OTHER_ID,
            },
          ])
          const actor = (yield* loadPrincipalFromDb(MEMBER_ID))!
          const asManager = Effect.provideService(CurrentActor, actor)
          assert.equal((yield* getUserById(CUSTOM_TARGET_USER_ID).pipe(asManager)).name, '部门外')
          const batch = batchUpdateUserStatus({
            ids: [JUNIOR_PEER_USER_ID, CUSTOM_TARGET_USER_ID],
            status: 'disabled',
          })
          assert.equal(
            extractErrorCode(yield* Effect.exit(batch.pipe(asManager))),
            'DATA_SCOPE_DENIED',
          )
          for (const id of [JUNIOR_PEER_USER_ID, CUSTOM_TARGET_USER_ID]) {
            assert.equal((yield* getUserById(id).pipe(asManager)).status, 'active')
          }
          const forbidden = [
            createRole({
              code: 'invalid_writer',
              name: '越级创建',
              permissions: ['user:write'],
              dataScope: 'ALL',
              status: 'active',
              customDepartmentIds: [],
            }).pipe(Effect.asVoid),
            createRole({
              code: 'invalid_override',
              name: '单项越级创建',
              permissions: ['user:write'],
              dataScope: 'SELF_ONLY',
              status: 'active',
              customDepartmentIds: [],
              scopeOverrides: [
                { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
              ],
            }).pipe(Effect.asVoid),
            updateRole({ id: ASSIGNABLE_ROLE_ID, status: 'disabled' }).pipe(Effect.asVoid),
            assignUserRoles({
              id: JUNIOR_PEER_USER_ID,
              addRoleIds: [ASSIGNABLE_ROLE_ID],
              removeRoleIds: [],
            }).pipe(Effect.asVoid),
            assignRoleMembers({ id: ASSIGNABLE_ROLE_ID, userIds: [JUNIOR_PEER_USER_ID] }).pipe(
              Effect.asVoid,
            ),
            updateRole({ id: CUSTOM_BLOCK_ROLE_ID, status: 'disabled' }).pipe(Effect.asVoid),
            assignUserRoles({
              id: JUNIOR_PEER_USER_ID,
              addRoleIds: [CUSTOM_BLOCK_ROLE_ID],
              removeRoleIds: [],
            }).pipe(Effect.asVoid),
            assignRoleMembers({ id: CUSTOM_BLOCK_ROLE_ID, userIds: [JUNIOR_PEER_USER_ID] }).pipe(
              Effect.asVoid,
            ),
          ]
          for (const operation of forbidden) {
            assert.equal(
              extractErrorCode(yield* Effect.exit(operation.pipe(asManager))),
              'FORBIDDEN',
            )
          }
          assert.isEmpty((yield* getUserById(JUNIOR_PEER_USER_ID).pipe(asManager)).roleIds)
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('调岗逐项复核停用角色的单项覆盖，越界时原归属和成员状态不变', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          // 用户管理允许跨部门，角色修改权仍只覆盖本部门。
          yield* db.use((d) =>
            d
              .update(roles)
              .set({
                permissions: ['role:write', 'role:read', 'user:write'],
                scopeOverrides: [
                  { permission: 'user:write', dataScope: 'ALL', customDepartmentIds: [] },
                ],
              })
              .where(eq(roles.id, ACCOUNT_ROLE_ID)),
          )
          yield* db.use((d) =>
            d.insert(roles).values({
              id: ASSIGNABLE_ROLE_ID,
              code: 'limited_target',
              name: '停用授权',
              dataScope: 'SELF_ONLY',
              permissions: ['role:write'],
              status: 'disabled',
              scopeOverrides: [
                { permission: 'role:write', dataScope: 'ALL', customDepartmentIds: [] },
              ],
            }),
          )
          yield* insertTestUsers({
            id: JUNIOR_PEER_USER_ID,
            username: 'relocated',
            name: '待调岗',
            departmentId: DEPT_ENGINEERING_ID,
          })
          yield* db.use((d) =>
            d.insert(userRoles).values({ userId: JUNIOR_PEER_USER_ID, roleId: ASSIGNABLE_ROLE_ID }),
          )
          const move = updateUser({
            id: JUNIOR_PEER_USER_ID,
            departmentId: DEPT_OTHER_ID,
            status: 'disabled',
          })
          assert.equal(extractErrorCode(yield* Effect.exit(move)), 'FORBIDDEN')
          const before = yield* getUserById(JUNIOR_PEER_USER_ID)
          assert.equal(before.departmentId, DEPT_ENGINEERING_ID)
          assert.equal(before.status, 'active')
          yield* removeRoleMembers({ id: ASSIGNABLE_ROLE_ID, userIds: [JUNIOR_PEER_USER_ID] }).pipe(
            Effect.provideService(CurrentActor, makeSuperAdminActor()),
          )
          assert.deepEqual(yield* move, { id: JUNIOR_PEER_USER_ID })
          const moved = yield* loadPrincipalFromDb(JUNIOR_PEER_USER_ID, true)
          assert.equal(moved?.departmentId, DEPT_OTHER_ID)
          assert.isTrue(moved?.isDisabled)
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('单项自定义部门和默认部门独立维护，缺失部门拒绝写入，停用授权仍阻止删除', () =>
    Effect.gen(function* () {
      const exit = yield* runAsSuperAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(departments).values({
              id: CUSTOM_BLOCK_DEPT_ID,
              code: 'custom_reference',
              name: '仅单项覆盖引用',
            }),
          )
          const role = yield* createRole({
            code: 'custom_override',
            name: '单项覆盖',
            status: 'disabled',
            permissions: ['user:read', 'user:write'],
            dataScope: 'CUSTOM',
            customDepartmentIds: [DEPT_ENGINEERING_ID],
            scopeOverrides: [
              {
                permission: 'user:read',
                dataScope: 'CUSTOM',
                customDepartmentIds: [CUSTOM_BLOCK_DEPT_ID],
              },
            ],
          })
          assert.deepEqual(role.customDepartmentIds, [DEPT_ENGINEERING_ID])
          assert.deepEqual(role.scopeOverrides[0]?.customDepartmentIds, [CUSTOM_BLOCK_DEPT_ID])
          const patch = updateRole({
            id: role.id,
            scopeOverrides: [
              {
                permission: 'user:read',
                dataScope: 'CUSTOM',
                customDepartmentIds: [SOFT_DELETED_DEPT_ID],
              },
            ],
          })
          assert.equal(extractErrorCode(yield* Effect.exit(patch)), 'NOT_FOUND')
          const remove = removeDepartment(CUSTOM_BLOCK_DEPT_ID)
          assert.equal(extractErrorCode(yield* Effect.exit(remove)), 'DEPENDENCY_IN_USE')
          const cleared = yield* updateRole({ id: role.id, scopeOverrides: [] })
          assert.deepEqual(cleared.customDepartmentIds, [DEPT_ENGINEERING_ID])
          assert.equal((yield* remove).deleted, true)
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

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
              patch.dataScope === 'DEPT_ONLY' ? 'UNPROCESSABLE_ENTITY' : 'FORBIDDEN',
            )
          }
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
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
          yield* insertTestUsers({
            id: JUNIOR_PEER_USER_ID,
            name: '其他部门成员',
            email: 'other-dept@example.test',
            username: 'other-dept',
            departmentId: DEPT_OTHER_ID,
          })
          yield* db.use((d) =>
            d.insert(userRoles).values({
              roleId: role.id,
              userId: JUNIOR_PEER_USER_ID,
              departmentId: DEPT_OTHER_ID,
            }),
          )
          const result = yield* Effect.exit(updateRole({ id: role.id, dataScope: 'DEPT_ONLY' }))
          assert.equal(extractErrorCode(result), 'DATA_SCOPE_DENIED')
          const [stored] = yield* db.use((d) =>
            d.select({ scope: roles.dataScope }).from(roles).where(eq(roles.id, role.id)),
          )
          assert.equal(stored?.scope, 'SELF_ONLY')
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('请求进入后撤销部门写权限，创建、更新和删除均拒绝且不改动部门', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptTreeAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          const snapshot = db.use((d) => d.select().from(departments).orderBy(departments.id))
          const before = yield* snapshot
          yield* db.use((d) =>
            d.update(roles).set({ permissions: [] }).where(eq(roles.id, TEST_DEPT_ADMIN_ROLE_ID)),
          )
          const id = DEPT_ENGINEERING_ID
          for (const operation of [
            createDepartment({
              parentId: id,
              code: 'DENIED',
              name: '子部门',
              sortOrder: 0,
              status: 'active',
            }).pipe(Effect.asVoid),
            updateDepartment({ id, name: '撤权后更新' }).pipe(Effect.asVoid),
            removeDepartment(id).pipe(Effect.asVoid),
          ]) {
            const result = yield* Effect.exit(operation)
            assert(Exit.isFailure(result))
            assert.include(Cause.squash(result.cause), { code: 'FORBIDDEN', status: 403 })
          }
          assert.deepEqual(yield* snapshot, before)
        }),
      )
      assert.isTrue(Exit.isSuccess(exit))
    }),
  )

  it.effect('混合数据范围仅允许在已授权的子树内创建子部门', () =>
    Effect.gen(function* () {
      const actor = makeDeptTreeAdminActor()
      const input = {
        code: 'CHILD_SCOPE',
        name: '子部门',
        status: 'active' as const,
        sortOrder: 0,
      }
      const denied = yield* runAs(
        actor,
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d.insert(roles).values({
              id: CUSTOM_OUT_SCOPE_ROLE_ID,
              code: 'custom_parent',
              name: '仅可见上级部门',
              dataScope: 'CUSTOM',
              permissions: ['department:write'],
            }),
          )
          yield* db.use((d) =>
            d.insert(roleDepartments).values({
              roleId: CUSTOM_OUT_SCOPE_ROLE_ID,
              departmentId: DEPT_OTHER_ID,
            }),
          )
          yield* db.use((d) =>
            d.insert(userRoles).values({
              roleId: CUSTOM_OUT_SCOPE_ROLE_ID,
              userId: MEMBER_ID,
            }),
          )
          return yield* createDepartment({ ...input, parentId: DEPT_OTHER_ID })
        }),
      )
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
        assignUserRoles({ id: MEMBER_ID, addRoleIds: [ADMIN_ROLE_ID], removeRoleIds: [] }),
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
          password: 'RoleFixture!2026',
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
          password: 'RoleFixture!2026',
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
          yield* insertTestUsers({
            id: HIGHER_PEER_USER_ID,
            name: '同部门高权主管',
            email: 'senior-peer@verluma.dev',
            username: 'senior-peer',
            departmentId: DEPT_ENGINEERING_ID,
            status: 'active',
            isSuperAdmin: false,
          })
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: HIGHER_PEER_USER_ID,
              departmentId: DEPT_ENGINEERING_ID,
              roleId: DEPT_MANAGER_ROLE_ID,
            }),
          )

          const disableExit = yield* Effect.exit(
            updateUser({ id: HIGHER_PEER_USER_ID, status: 'disabled' }),
          )
          const stripRolesExit = yield* Effect.exit(
            assignUserRoles({
              id: HIGHER_PEER_USER_ID,
              addRoleIds: [],
              removeRoleIds: [DEPT_MANAGER_ROLE_ID],
            }),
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

          yield* insertTestUsers([
            {
              id: HIGHER_PEER_USER_ID,
              name: '同部门高权主管',
              email: 'senior-session@verluma.dev',
              username: 'senior-session',
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              isSuperAdmin: false,
            },
            {
              id: JUNIOR_PEER_USER_ID,
              name: '同部门普通成员',
              email: 'junior-session@verluma.dev',
              username: 'junior-session',
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              isSuperAdmin: false,
            },
          ])
          yield* db.use((d) =>
            d.insert(userRoles).values([
              {
                userId: HIGHER_PEER_USER_ID,
                roleId: DEPT_MANAGER_ROLE_ID,
                departmentId: DEPT_ENGINEERING_ID,
              },
              // 普通成员角色含 dict:read 等基础权限；先给无角色低权成员测试放行，再对比高权主管拦截
            ]),
          )
          const sessionStore = yield* SessionStoreService
          yield* sessionStore.seedSession({
            id: SUPER_SESSION_ID,
            token: 'tok-super-session',
            userId: SUPER_ADMIN_ID,
            expiresAt,
          })
          yield* sessionStore.seedSession({
            id: HIGHER_SESSION_ID,
            token: 'tok-higher-session',
            userId: HIGHER_PEER_USER_ID,
            expiresAt,
          })
          yield* sessionStore.seedSession({
            id: JUNIOR_SESSION_ID,
            token: 'tok-junior-session',
            userId: JUNIOR_PEER_USER_ID,
            expiresAt,
          })

          const revokeSuperExit = yield* Effect.exit(
            revokeUserSession({ id: SUPER_ADMIN_ID, sessionId: SUPER_SESSION_ID }),
          )
          const revokeHigherExit = yield* Effect.exit(
            revokeUserSession({ id: HIGHER_PEER_USER_ID, sessionId: HIGHER_SESSION_ID }),
          )
          const revokeJuniorExit = yield* Effect.exit(
            revokeUserSession({ id: JUNIOR_PEER_USER_ID, sessionId: JUNIOR_SESSION_ID }),
          )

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
          // 部门管理员仅持有 user/role 权限，不含 param:read，发起 params 导出必须被拒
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
          newPassword: 'RoleFixture!2026',
          mustChangePassword: true,
        }),
      )
      assert.strictEqual(extractErrorCode(deptAdminExit), 'FORBIDDEN')

      const superAdminExit = yield* runAsSuperAdmin(
        resetUserPassword({
          id: SUPER_ADMIN_ID,
          newPassword: 'RoleFixture!2026',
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
          yield* insertTestUsers({
            id: CUSTOM_TARGET_USER_ID,
            name: '越权自定义目标用户',
            email: 'custom-target@verluma.dev',
            username: 'custom-target',
            departmentId: DEPT_ENGINEERING_ID,
            status: 'active',
            isSuperAdmin: false,
          })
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
              password: 'RoleFixture!2026',
              mustChangePassword: true,
              departmentId: DEPT_ENGINEERING_ID,
              status: 'active',
              roleIds: [CUSTOM_OUT_SCOPE_ROLE_ID],
            }),
          )
          const grantAssignExit = yield* Effect.exit(
            assignUserRoles({
              id: CUSTOM_TARGET_USER_ID,
              addRoleIds: [CUSTOM_OUT_SCOPE_ROLE_ID],
              removeRoleIds: [],
            }),
          )
          const resetExit = yield* Effect.exit(
            resetUserPassword({
              id: CUSTOM_TARGET_USER_ID,
              newPassword: 'RoleFixture!2026',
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
          yield* insertTestUsers({
            id: SOFT_DELETED_USER_ID,
            name: '软删除成员',
            email: 'soft-deleted-user@verluma.dev',
            username: 'soft-deleted-user',
            departmentId: SOFT_DELETED_DEPT_ID,
            status: 'active',
            isSuperAdmin: false,
          })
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
              .insert(departmentLeaders)
              .values({ userId: MEMBER_ID, departmentId: DEPT_ENGINEERING_ID }),
          )
          return yield* listDepartments({})
        }),
      )

      assert.isTrue(Exit.isSuccess(exit))
      const value = Exit.isSuccess(exit) ? exit.value : null
      const ownDept = value?.items.find((dept) => dept.id === DEPT_ENGINEERING_ID)
      const outOfScopeDept = value?.items.find((dept) => dept.id === DEPT_OTHER_ID)
      assert.deepEqual(ownDept?.leaders, [{ id: MEMBER_ID, name: '研发成员' }])
      assert.deepEqual(outOfScopeDept?.leaders, [])
    }),
  )

  it.effect('部门写入回执不能借写权限读取范围外的负责人', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptTreeAdmin(
        Effect.gen(function* () {
          const db = yield* DbService
          yield* db.use((d) =>
            d
              .update(roles)
              .set({
                scopeOverrides: [
                  {
                    permission: 'department:read',
                    dataScope: 'SELF_ONLY',
                    customDepartmentIds: [],
                  },
                ],
              })
              .where(eq(roles.id, TEST_DEPT_ADMIN_ROLE_ID)),
          )
          const created = yield* createDepartment({
            code: 'hidden_leader',
            name: '隐藏负责人',
            status: 'active',
            parentId: DEPT_ENGINEERING_ID,
            leaderUserIds: [MEMBER_ID],
            sortOrder: 50,
          })
          const updated = yield* updateDepartment({ id: created.id, name: '修改部门名称' })
          for (const row of [created, updated]) {
            assert.isEmpty(row.leaders)
          }
          const [stored] = yield* db.use((d) =>
            d
              .select({ id: departmentLeaders.userId })
              .from(departmentLeaders)
              .where(eq(departmentLeaders.departmentId, created.id)),
          )
          assert.equal(stored?.id, MEMBER_ID)
        }),
      )
      if (Exit.isFailure(exit)) {
        throw Cause.squash(exit.cause)
      }
    }),
  )

  it.effect('跨数据范围设置部门负责人一律拒绝', () =>
    Effect.gen(function* () {
      const exit = yield* runAsDeptTreeAdmin(
        Effect.gen(function* () {
          yield* insertTestUsers({
            id: OUT_OF_SCOPE_LEADER_ID,
            name: '范围外负责人',
            email: 'out-scope-leader@verluma.dev',
            username: 'out-scope-leader',
            departmentId: DEPT_OTHER_ID,
            status: 'active',
            isSuperAdmin: false,
          })

          const createExit = yield* Effect.exit(
            createDepartment({
              parentId: DEPT_ENGINEERING_ID,
              code: 'cross_scope_leader_probe',
              name: '跨范围负责人部门',
              sortOrder: 60,
              status: 'active',
              leaderUserIds: [MEMBER_ID, OUT_OF_SCOPE_LEADER_ID],
            }),
          )
          const updateExit = yield* Effect.exit(
            updateDepartment({
              id: DEPT_ENGINEERING_ID,
              leaderUserIds: [MEMBER_ID, OUT_OF_SCOPE_LEADER_ID],
            }),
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
        auditLayerStub(),
        hatchetLayerStub(),
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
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
                      permissions: ['user:read', 'user:write'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ROLE_CUSTOM_X_ID,
                      code: 'mix_actor_custom_x',
                      name: '操作者跨部门自定义角色',
                      dataScope: 'CUSTOM',
                      // 操作者在 X 同时具备用户及成员调整权，单独验证扁平部门不能用于授予子树。
                      permissions: ['user:read', 'user:write', 'role:write'],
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

                yield* insertTestUsers([
                  {
                    id: ACTOR_A_ID,
                    name: '复合范围操作者A',
                    email: 'mix-actor-a@verluma.dev',
                    username: 'mix-actor-a',
                    departmentId: DEPT_A_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: USER_B_DX_PLAIN_ID,
                    name: 'DX普通成员',
                    email: 'mix-dx-plain@verluma.dev',
                    username: 'mix-dx-plain',
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: USER_B_DX_TREE_ID,
                    name: 'DX子树主管',
                    email: 'mix-dx-tree@verluma.dev',
                    username: 'mix-dx-tree',
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: USER_B_LEAF_TREE_ID,
                    name: '叶节点X子树主管',
                    email: 'mix-leaf-tree@verluma.dev',
                    username: 'mix-leaf-tree',
                    departmentId: DEPT_LEAF_X_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: USER_B_DA1_TREE_ID,
                    name: 'DA1子树主管',
                    email: 'mix-da1-tree@verluma.dev',
                    username: 'mix-da1-tree',
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: USER_B_DA1_PLAIN_ID,
                    name: 'DA1普通成员',
                    email: 'mix-da1-plain@verluma.dev',
                    username: 'mix-da1-plain',
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                ])

                yield* db.use((d) =>
                  d.insert(userRoles).values([
                    { userId: ACTOR_A_ID, roleId: ROLE_TREE_ID, departmentId: DEPT_A_ID },
                    { userId: ACTOR_A_ID, roleId: ROLE_CUSTOM_X_ID },
                    {
                      userId: USER_B_DX_PLAIN_ID,
                      roleId: ROLE_UPGRADE_PROBE_ID,
                      departmentId: DEPT_X_ID,
                    },
                    {
                      userId: USER_B_DX_TREE_ID,
                      roleId: ROLE_GRANT_TREE_ID,
                      departmentId: DEPT_X_ID,
                    },
                    {
                      userId: USER_B_LEAF_TREE_ID,
                      roleId: ROLE_GRANT_TREE_ID,
                      departmentId: DEPT_LEAF_X_ID,
                    },
                    {
                      userId: USER_B_DA1_TREE_ID,
                      roleId: ROLE_GRANT_TREE_ID,
                      departmentId: DEPT_A1_ID,
                    },
                  ]),
                )

                const sessionStore = yield* SessionStoreService
                yield* sessionStore.seedSession({
                  id: SESS_DX_TREE_ID,
                  token: 'tok-mix-dx-tree',
                  userId: USER_B_DX_TREE_ID,
                  expiresAt,
                })
                yield* sessionStore.seedSession({
                  id: SESS_LEAF_TREE_ID,
                  token: 'tok-mix-leaf-tree',
                  userId: USER_B_LEAF_TREE_ID,
                  expiresAt,
                })
                yield* sessionStore.seedSession({
                  id: SESS_DA1_TREE_ID,
                  token: 'tok-mix-da1-tree',
                  userId: USER_B_DA1_TREE_ID,
                  expiresAt,
                })

                // 通过真实 loadPrincipalFromDb 加载操作者 A，验证全链路行为
                const loadedActor = yield* loadPrincipalFromDb(ACTOR_A_ID)
                assert.isNotNull(loadedActor)
                const actorA = loadedActor!

                const runAsActorA = <A>(
                  eff: Effect.Effect<
                    A,
                    AppError,
                    | DbService
                    | AuthzService
                    | AuditService
                    | HatchetService
                    | SessionStoreService
                    | CurrentActor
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
                    password: 'RoleFixture!2026',
                    mustChangePassword: true,
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    roleIds: [],
                    departmentRoleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const createTreeInLeaf = yield* runAsActorA(
                  createUser({
                    name: '叶节点越权子树新用户',
                    email: 'mix-create-leaf-tree@verluma.dev',
                    username: 'mix_create_leaf_tree',
                    password: 'RoleFixture!2026',
                    mustChangePassword: true,
                    departmentId: DEPT_LEAF_X_ID,
                    status: 'active',
                    roleIds: [],
                    departmentRoleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const assignTreeToDx = yield* runAsActorA(
                  assignUserRoles({
                    id: USER_B_DX_PLAIN_ID,
                    departmentId: DEPT_X_ID,
                    addRoleIds: [ROLE_GRANT_TREE_ID],
                    removeRoleIds: [],
                  }),
                )
                const assignMemberTreeToDx = yield* runAsActorA(
                  assignRoleMembers({ id: ROLE_GRANT_TREE_ID, userIds: [USER_B_DX_PLAIN_ID] }),
                )
                // 调岗不迁移旧授权。显式向 D_X 追加子树授权仍需拒绝，角色编辑同样不能越界。
                const moveSubtreeUserToDx = yield* runAsActorA(
                  updateUser({ id: USER_B_DA1_TREE_ID, departmentId: DEPT_X_ID }),
                )
                assert.isTrue(Exit.isSuccess(moveSubtreeUserToDx))
                const afterMove = yield* loadPrincipalFromDb(USER_B_DA1_TREE_ID, true)
                assert.isEmpty(afterMove!.roles)
                const moveBack = yield* runAsActorA(
                  updateUser({ id: USER_B_DA1_TREE_ID, departmentId: DEPT_A1_ID }),
                )
                assert.isTrue(Exit.isSuccess(moveBack))
                yield* assignUserRoles({
                  id: USER_B_DA1_TREE_ID,
                  departmentId: DEPT_A1_ID,
                  addRoleIds: [ROLE_GRANT_TREE_ID],
                  removeRoleIds: [],
                }).pipe(Effect.provideService(CurrentActor, makeSuperAdminActor()))
                const moveSelfToDx = yield* runAsActorA(
                  assignUserRoles({
                    id: ACTOR_A_ID,
                    departmentId: DEPT_X_ID,
                    addRoleIds: [ROLE_GRANT_TREE_ID],
                    removeRoleIds: [],
                  }),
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
                    password: 'RoleFixture!2026',
                    mustChangePassword: true,
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    departmentRoleIds: [ROLE_DEPT_ONLY_ID],
                    roleIds: [ROLE_SELF_ONLY_ID, ROLE_CUSTOM_X_ID],
                  }),
                )
                const createTreeInDa1 = yield* runAsActorA(
                  createUser({
                    name: 'DA1合法子树用户',
                    email: 'mix-create-da1-tree@verluma.dev',
                    username: 'mix_create_da1_tree',
                    password: 'RoleFixture!2026',
                    mustChangePassword: true,
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    roleIds: [],
                    departmentRoleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const assignMemberTreeToDa1 = yield* runAsActorA(
                  assignUserRoles({
                    id: USER_B_DA1_PLAIN_ID,
                    departmentId: DEPT_A1_ID,
                    addRoleIds: [ROLE_GRANT_TREE_ID],
                    removeRoleIds: [],
                  }),
                )

                // 2) 双向防越级链：管理 D_X / D_LEAF_X 中已持有 DEPT_AND_CHILDREN 的用户必须全入口拒绝
                const resetDxTreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_DX_TREE_ID,
                    newPassword: 'RoleFixture!2026',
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
                  assignUserRoles({
                    id: USER_B_DX_TREE_ID,
                    departmentId: DEPT_X_ID,
                    addRoleIds: [],
                    removeRoleIds: [ROLE_GRANT_TREE_ID],
                  }),
                )
                const removeDxTreeRoleMember = yield* runAsActorA(
                  removeRoleMembers({ id: ROLE_GRANT_TREE_ID, userIds: [USER_B_DX_TREE_ID] }),
                )
                const revokeDxTreeSess = yield* runAsActorA(
                  revokeUserSession({ id: USER_B_DX_TREE_ID, sessionId: SESS_DX_TREE_ID }),
                )
                const revokeLeafTreeSess = yield* runAsActorA(
                  revokeUserSession({ id: USER_B_LEAF_TREE_ID, sessionId: SESS_LEAF_TREE_ID }),
                )
                const resetLeafTreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_LEAF_TREE_ID,
                    newPassword: 'RoleFixture!2026',
                    mustChangePassword: true,
                  }),
                )

                // 正例：管理操作者自身子树内（D_A1）持有 DEPT_AND_CHILDREN 且权限为子集的用户放行
                // 先测试踢出会话再重置密码（resetUserPassword 会顺带撤销该用户全部活跃会话）
                const revokeDa1TreeSess = yield* runAsActorA(
                  revokeUserSession({ id: USER_B_DA1_TREE_ID, sessionId: SESS_DA1_TREE_ID }),
                )
                const resetDa1TreePwd = yield* runAsActorA(
                  resetUserPassword({
                    id: USER_B_DA1_TREE_ID,
                    newPassword: 'RoleFixture!2026',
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
          moveSubtreeUserToDx: null,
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

  it.effect(
    '暂禁态高权角色仍计入双向防越级、部门调动守卫、成员移除守卫与 assignUserRoles 审计前快照',
    () => {
      const DISABLED_HIGH_ROLE_ID = '0195b4e2-0000-7000-8000-000000000841'
      const DISABLED_TREE_ROLE_ID = '0195b4e2-0000-7000-8000-000000000842'
      const ACTIVE_CUSTOM_X_ROLE_ID = '0195b4e2-0000-7000-8000-000000000843'
      const ACTIVE_ACTOR_TREE_ROLE_ID = '0195b4e2-0000-7000-8000-000000000844'
      const ACTIVE_LOW_ROLE_ID = '0195b4e2-0000-7000-8000-000000000845'
      const DEPT_A_ID = '0195b4e2-0000-7000-8000-000000000851'
      const DEPT_A1_ID = '0195b4e2-0000-7000-8000-000000000852'
      const DEPT_X_ID = '0195b4e2-0000-7000-8000-000000000853'
      const MIXED_ACTOR_ID = '0195b4e2-0000-7000-8000-000000000861'
      const TARGET_DISABLED_HIGH_ID = '0195b4e2-0000-7000-8000-000000000862'
      const TARGET_DISABLED_TREE_DA1_ID = '0195b4e2-0000-7000-8000-000000000863'
      const TARGET_DISABLED_TREE_DX_ID = '0195b4e2-0000-7000-8000-000000000864'
      const TARGET_HIGH_SESSION_ID = '0195b4e2-0000-7000-8000-000000000865'

      const auditLogs: AuditLogInput[] = []
      const testLayer = Layer.mergeAll(
        harness.dbLayer,
        AuthzService.layer,
        auditLayerStub(auditLogs),
        hatchetLayerStub(),
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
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

                yield* db.use((d) =>
                  d.insert(departments).values([
                    {
                      id: DEPT_A_ID,
                      parentId: DEPT_OTHER_ID,
                      code: 'DIS_DEPT_A',
                      name: '暂禁测试事业部A',
                      ancestors: `/${DEPT_OTHER_ID}`,
                      sortOrder: 80,
                      status: 'active',
                    },
                    {
                      id: DEPT_A1_ID,
                      parentId: DEPT_A_ID,
                      code: 'DIS_DEPT_A1',
                      name: '暂禁测试事业部A子组',
                      ancestors: `/${DEPT_OTHER_ID}/${DEPT_A_ID}`,
                      sortOrder: 81,
                      status: 'active',
                    },
                    {
                      id: DEPT_X_ID,
                      parentId: DEPT_OTHER_ID,
                      code: 'DIS_DEPT_X',
                      name: '暂禁测试自定义部门X',
                      ancestors: `/${DEPT_OTHER_ID}`,
                      sortOrder: 82,
                      status: 'active',
                    },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(roles).values([
                    {
                      id: DISABLED_HIGH_ROLE_ID,
                      code: 'disabled_global_auditor',
                      name: '暂禁全局高权角色',
                      dataScope: 'ALL',
                      permissions: ['audit:read'],
                      isSystem: false,
                      status: 'disabled',
                    },
                    {
                      id: DISABLED_TREE_ROLE_ID,
                      code: 'disabled_dept_tree_role',
                      name: '暂禁子树角色',
                      dataScope: 'DEPT_AND_CHILDREN',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'disabled',
                    },
                    {
                      id: ACTIVE_ACTOR_TREE_ROLE_ID,
                      code: 'dis_actor_tree_role',
                      name: '操作者启用子树角色',
                      dataScope: 'DEPT_AND_CHILDREN',
                      permissions: ['user:read', 'user:write'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ACTIVE_CUSTOM_X_ROLE_ID,
                      code: 'dis_actor_custom_x',
                      name: '操作者自定义X角色',
                      dataScope: 'CUSTOM',
                      permissions: ['user:read', 'user:write', 'role:write'],
                      isSystem: false,
                      status: 'active',
                    },
                    {
                      id: ACTIVE_LOW_ROLE_ID,
                      code: 'dis_active_low_role',
                      name: '普通启用角色',
                      dataScope: 'SELF_ONLY',
                      permissions: ['user:read'],
                      isSystem: false,
                      status: 'active',
                    },
                  ]),
                )

                yield* db.use((d) =>
                  d.insert(roleDepartments).values({
                    roleId: ACTIVE_CUSTOM_X_ROLE_ID,
                    departmentId: DEPT_X_ID,
                  }),
                )

                yield* insertTestUsers([
                  {
                    id: MIXED_ACTOR_ID,
                    name: '暂禁测试操作者',
                    email: 'dis-actor@verluma.dev',
                    username: 'dis-actor',
                    departmentId: DEPT_A_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: TARGET_DISABLED_HIGH_ID,
                    name: '持暂禁高权角色目标',
                    email: 'dis-high-target@verluma.dev',
                    username: 'dis-high-target',
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: TARGET_DISABLED_TREE_DA1_ID,
                    name: '持暂禁子树角色DA1目标',
                    email: 'dis-tree-da1@verluma.dev',
                    username: 'dis-tree-da1',
                    departmentId: DEPT_A1_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                  {
                    id: TARGET_DISABLED_TREE_DX_ID,
                    name: '持暂禁子树角色DX目标',
                    email: 'dis-tree-dx@verluma.dev',
                    username: 'dis-tree-dx',
                    departmentId: DEPT_X_ID,
                    status: 'active',
                    isSuperAdmin: false,
                  },
                ])

                yield* db.use((d) =>
                  d.insert(userRoles).values([
                    {
                      userId: MIXED_ACTOR_ID,
                      roleId: ACTIVE_ACTOR_TREE_ROLE_ID,
                      departmentId: DEPT_A_ID,
                    },
                    { userId: MIXED_ACTOR_ID, roleId: ACTIVE_CUSTOM_X_ROLE_ID },
                    { userId: TARGET_DISABLED_HIGH_ID, roleId: DISABLED_HIGH_ROLE_ID },
                    { userId: TARGET_DISABLED_HIGH_ID, roleId: ACTIVE_LOW_ROLE_ID },
                    {
                      userId: TARGET_DISABLED_TREE_DA1_ID,
                      roleId: DISABLED_TREE_ROLE_ID,
                      departmentId: DEPT_A1_ID,
                    },
                    {
                      userId: TARGET_DISABLED_TREE_DX_ID,
                      roleId: DISABLED_TREE_ROLE_ID,
                      departmentId: DEPT_X_ID,
                    },
                  ]),
                )

                const sessionStore = yield* SessionStoreService
                yield* sessionStore.seedSession({
                  id: TARGET_HIGH_SESSION_ID,
                  token: 'tok-disabled-high-role-target',
                  userId: TARGET_DISABLED_HIGH_ID,
                  expiresAt,
                })

                const loadedActor = yield* loadPrincipalFromDb(MIXED_ACTOR_ID)
                assert.isNotNull(loadedActor)
                const mixedActor = loadedActor!

                const asMixed = <A>(
                  eff: Effect.Effect<
                    A,
                    AppError,
                    | DbService
                    | AuthzService
                    | AuditService
                    | HatchetService
                    | SessionStoreService
                    | CurrentActor
                  >,
                ) =>
                  Effect.exit(
                    eff.pipe(
                      Effect.provideService(CurrentRequestContext, makeContext(mixedActor)),
                      Effect.provideService(CurrentActor, mixedActor),
                    ),
                  )

                // 1) 目标持有暂禁态高权角色：低权管理员禁止重置密码、调动部门、清空角色、停用、删除与踢会话
                const resetHigh = yield* asMixed(
                  resetUserPassword({
                    id: TARGET_DISABLED_HIGH_ID,
                    newPassword: 'RoleFixture!2026',
                    mustChangePassword: true,
                  }),
                )
                const moveHigh = yield* asMixed(
                  updateUser({ id: TARGET_DISABLED_HIGH_ID, departmentId: DEPT_A_ID }),
                )
                const stripHigh = yield* asMixed(
                  assignUserRoles({
                    id: TARGET_DISABLED_HIGH_ID,
                    addRoleIds: [],
                    removeRoleIds: [DISABLED_HIGH_ROLE_ID],
                  }),
                )
                const removeHighMember = yield* asMixed(
                  removeRoleMembers({
                    id: ACTIVE_LOW_ROLE_ID,
                    userIds: [TARGET_DISABLED_HIGH_ID],
                  }),
                )
                const revokeHighSession = yield* asMixed(
                  revokeUserSession({
                    id: TARGET_DISABLED_HIGH_ID,
                    sessionId: TARGET_HIGH_SESSION_ID,
                  }),
                )

                // 2) 已离开原部门的停用角色也必须回收。禁止从 DX 成员移除超出授权范围的暂禁子树角色。
                const moveDisabledTreeToDx = yield* asMixed(
                  updateUser({ id: TARGET_DISABLED_TREE_DA1_ID, departmentId: DEPT_X_ID }),
                )
                assert.isEmpty(
                  yield* db.use((d) =>
                    d
                      .select()
                      .from(userRoles)
                      .where(eq(userRoles.userId, TARGET_DISABLED_TREE_DA1_ID)),
                  ),
                )
                const stripDisabledTreeFromDx = yield* asMixed(
                  removeRoleMembers({
                    id: DISABLED_TREE_ROLE_ID,
                    userIds: [TARGET_DISABLED_TREE_DX_ID],
                  }),
                )

                // 3) 超管新增角色时，既有绑定时间不变，审计前后均保留暂禁角色。
                const superActor = makeSuperAdminActor()
                const readBindings = () =>
                  db.use((d) =>
                    d
                      .select({ id: userRoles.roleId, at: userRoles.createdAt })
                      .from(userRoles)
                      .where(eq(userRoles.userId, TARGET_DISABLED_HIGH_ID))
                      .orderBy(userRoles.roleId),
                  )
                const original = yield* readBindings()
                const updated = yield* assignUserRoles({
                  id: TARGET_DISABLED_HIGH_ID,
                  addRoleIds: [ACTIVE_CUSTOM_X_ROLE_ID],
                  removeRoleIds: [],
                }).pipe(
                  Effect.provideService(CurrentRequestContext, makeContext(superActor)),
                  Effect.provideService(CurrentActor, superActor),
                )
                const assignAudit = auditLogs.find((entry) => entry.action === 'user:assign-roles')
                assert.deepStrictEqual(
                  (yield* readBindings()).filter(({ id }) => id !== ACTIVE_CUSTOM_X_ROLE_ID),
                  original,
                )
                assert.isDefined(assignAudit)
                assert.sameMembers((assignAudit.afterSnapshot as { roleIds: string[] }).roleIds, [
                  DISABLED_HIGH_ROLE_ID,
                  ACTIVE_LOW_ROLE_ID,
                  ACTIVE_CUSTOM_X_ROLE_ID,
                ])
                const beforeRoleIds = [
                  ...((assignAudit.beforeSnapshot as { roleIds?: string[] } | undefined)?.roleIds ??
                    []),
                ].sort()

                return {
                  resetHigh: extractErrorCode(resetHigh),
                  moveHigh: extractErrorCode(moveHigh),
                  stripHigh: extractErrorCode(stripHigh),
                  removeHighMember: extractErrorCode(removeHighMember),
                  revokeHighSession: extractErrorCode(revokeHighSession),
                  moveDisabledTreeToDx: extractErrorCode(moveDisabledTreeToDx),
                  stripDisabledTreeFromDx: extractErrorCode(stripDisabledTreeFromDx),
                  beforeRoleIds,
                  afterRoleIds: AdminUserSchema.parse(updated).roleIds.toSorted(),
                }
              }),
            )
            .pipe(Effect.provide(testLayer)),
        )

        const value = Exit.isSuccess(exit) ? exit.value : null
        assert.deepStrictEqual(value, {
          resetHigh: 'FORBIDDEN',
          moveHigh: 'FORBIDDEN',
          stripHigh: 'FORBIDDEN',
          removeHighMember: 'FORBIDDEN',
          revokeHighSession: 'FORBIDDEN',
          moveDisabledTreeToDx: null,
          stripDisabledTreeFromDx: 'FORBIDDEN',
          beforeRoleIds: [DISABLED_HIGH_ROLE_ID, ACTIVE_LOW_ROLE_ID].sort(),
          afterRoleIds: [ACTIVE_CUSTOM_X_ROLE_ID, ACTIVE_LOW_ROLE_ID].sort(),
        })
      })
    },
  )

  it.effect(
    '管理员重置密码、停用与软删除同事务清理挂起 2fa-* 验证令牌，不影响其他用户与非 2FA 记录',
    () => {
      const TARGET_A_ID = '0195b4e2-0000-7000-8000-000000000871'
      const TARGET_B_ID = '0195b4e2-0000-7000-8000-000000000872'
      const TARGET_C_ID = '0195b4e2-0000-7000-8000-000000000873'
      const TARGET_D_ID = '0195b4e2-0000-7000-8000-000000000875'
      const TARGET_E_ID = '0195b4e2-0000-7000-8000-000000000876'
      const BYSTANDER_ID = '0195b4e2-0000-7000-8000-000000000874'

      return Effect.gen(function* () {
        const exit = yield* runAsSuperAdmin(
          Effect.gen(function* () {
            const db = yield* DbService
            const expiresAt = instantToDate(
              Temporal.Instant.fromEpochMilliseconds((yield* Clock.currentTimeMillis) + 600_000),
            )

            yield* insertTestUsers([
              {
                id: TARGET_A_ID,
                name: '2FA改密目标',
                email: '2fa-reset@verluma.dev',
                username: 'twofa_reset_target',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: TARGET_B_ID,
                name: '2FA停用目标',
                email: '2fa-disable@verluma.dev',
                username: 'twofa_disable_target',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: TARGET_C_ID,
                name: '2FA批量删除目标',
                email: '2fa-delete@verluma.dev',
                username: 'twofa_delete_target',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: TARGET_D_ID,
                name: '2FA批量停用目标',
                email: '2fa-batch-disable@verluma.dev',
                username: 'twofa_batch_disable_target',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: TARGET_E_ID,
                name: '2FA单条删除目标',
                email: '2fa-single-delete@verluma.dev',
                username: 'twofa_single_delete_target',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
              {
                id: BYSTANDER_ID,
                name: '2FA旁观用户',
                email: '2fa-bystander@verluma.dev',
                username: 'twofa_bystander',
                departmentId: DEPT_ENGINEERING_ID,
                status: 'active',
                isSuperAdmin: false,
              },
            ])

            yield* db.use((d) =>
              d.insert(verifications).values([
                { identifier: '2fa-token-a', value: TARGET_A_ID, expiresAt },
                { identifier: '2fa-attempts-2fa-token-a', value: '0', expiresAt },
                { identifier: 'email-verify-a', value: TARGET_A_ID, expiresAt },
                { identifier: '2fa-token-b', value: TARGET_B_ID, expiresAt },
                { identifier: '2fa-attempts-2fa-token-b', value: '0', expiresAt },
                { identifier: '2fa-token-c', value: TARGET_C_ID, expiresAt },
                { identifier: '2fa-otp-2fa-token-c', value: 'hash:0', expiresAt },
                { identifier: '2fa-token-d', value: TARGET_D_ID, expiresAt },
                { identifier: '2fa-token-e', value: TARGET_E_ID, expiresAt },
                { identifier: '2fa-token-bystander', value: BYSTANDER_ID, expiresAt },
              ]),
            )

            // 1) 重置密码清理 TARGET_A 的 2fa-* 及 attempts 记录，保留非 2FA 记录与旁观者令牌
            yield* resetUserPassword({
              id: TARGET_A_ID,
              newPassword: 'RoleFixture!2026',
              mustChangePassword: true,
            })
            // 2) 单条停用清理 TARGET_B 的 2fa-*
            yield* updateUser({ id: TARGET_B_ID, status: 'disabled' })
            // 3) 批量软删除清理 TARGET_C 的 2fa-* 及 otp 关联记录
            yield* batchRemoveUsers({ ids: [TARGET_C_ID] })
            // 4) 批量停用清理 TARGET_D 的 2fa-*
            yield* batchUpdateUserStatus({ ids: [TARGET_D_ID], status: 'disabled' })
            // 5) 单条软删除清理 TARGET_E 的 2fa-*
            yield* removeUser(TARGET_E_ID)

            const remaining = yield* db.use((d) =>
              d.select({ identifier: verifications.identifier }).from(verifications),
            )
            return remaining.map((row) => row.identifier).sort()
          }),
        )

        const remaining = Exit.isSuccess(exit) ? exit.value : null
        assert.deepStrictEqual(remaining, ['2fa-token-bystander', 'email-verify-a'])
      })
    },
  )
})
