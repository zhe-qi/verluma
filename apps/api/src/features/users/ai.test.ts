import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, describe, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, beforeEach } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService, parseEnv, type AppEnv } from '#infra/env'
import { AiCapabilityRegistry, createAiCapabilityRegistry } from '#shared/ai/capabilities'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { roles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import { diagnoseMenuAccess } from './ai.service.ts'

const { userMember, userSuperAdmin, roleMember } = SEED_IDS
const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())

it('角色筛选要求双读权，单权仍可按状态查用户，旧版脱敏快照从严拒绝', () => {
  const tool = registry.getReadTool('queryUsers')!
  const single = new Set(['user:read'] as const)
  const both = new Set(['user:read', 'role:read'] as const)
  assert.notMatch(JSON.stringify(tool.inputSchema(single)), /roleName|roleCode/)
  assert.match(JSON.stringify(tool.inputSchema(both)), /roleName/)
  assert.deepEqual(tool.parse({ status: 'active' }).requiredReadPermissions, ['user:read'])
  for (const input of [
    { roleCode: 'member' },
    { roleName: '普通' },
    { roleName: '普通', roleCode: 'member' },
  ]) {
    assert.deepEqual(tool.parse(input).requiredReadPermissions, ['user:read', 'role:read'])
  }
  assert.isFalse(tool.canReplayFilters?.({ toolVersion: 2, input: {} }))
  assert.isTrue(tool.canReplayFilters({ toolVersion: 3, input: {} }))
  if (!hasDepartmentScope) {
    assert.notMatch(JSON.stringify(tool.inputSchema(both)), /departmentId|departmentName/i)
    assert.throws(() => tool.parse({ departmentName: '研发' }))
    assert.isUndefined(registry.getReadTool('queryDepartmentMembers'))
    assert.isUndefined(registry.getReadTool('queryDepartmentsWithDisabledMembers'))
    const skills = registry.getReadTool('readBusinessSkill')
    assert.notInclude(
      JSON.stringify(skills?.inputSchema(new Set(['ai:use', 'user:read', 'role:read'])) ?? null),
      'department-members',
    )
  }
})

describe('目标成员菜单访问诊断', () => {
  let harness: PgliteTestHarness
  let env: AppEnv
  const services = () =>
    Layer.mergeAll(
      harness.dbLayer,
      AuthzService.layer,
      Layer.succeed(EnvService, env),
      Layer.succeed(AiCapabilityRegistry, registry),
    )
  beforeAll(async () => {
    env = parseEnv(parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8')))
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })
  afterAll(() => harness.close())
  beforeEach(async () => {
    const db = drizzle({ client: harness.pg })
    await db
      .update(roles)
      .set({ status: 'active', permissions: ['user:read'] })
      .where(eq(roles.id, roleMember))
    await db
      .update(users)
      .set({ status: 'active', mustChangePassword: false })
      .where(eq(users.id, userMember))
  })

  it('仅允许两个已登记的菜单，目录和调用均要求用户与角色读权', () => {
    const tool = registry.getReadTool('diagnoseMenuAccess')!
    assert.isNotNull(tool.inputSchema(new Set(['user:read', 'role:read'])))
    assert.isNull(tool.inputSchema(new Set(['user:read'])))
    assert.isNull(tool.inputSchema(new Set(['role:read'])))
    assert.throws(() => tool.parse({ id: userMember, pathname: '/system/dicts' }))
    const plan = tool.parse({ id: userMember, pathname: '/system/users' })
    assert.deepEqual(plan.requiredReadPermissions, ['user:read', 'role:read'])
    assert.deepEqual(
      tool.projectForModel(
        {
          id: userMember,
          roleIds: [roleMember],
          decision: 'allowed',
          rowScope: '仅本人',
        },
        new Set(),
      ).value,
      { decision: 'allowed', rowScope: '仅本人' },
    )
  })

  it.effect('用目标当前的角色和账号状态判定，功能权限与可见范围分开说明', () =>
    Effect.gen(function* () {
      const actor = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const db = yield* DbService
      const inspect = (pathname: '/system/users' | '/system/roles') =>
        diagnoseMenuAccess(userMember, pathname).pipe(Effect.provideService(CurrentActor, actor))
      assert.deepEqual(yield* inspect('/system/users'), {
        decision: 'allowed',
        reason: '当前授权允许访问该菜单',
        rowScope: hasDepartmentScope ? '仅本人' : '仅本人，未安装部门模块',
        unverified: '实际登录会话、菜单显示和页面筛选条件',
      })
      assert.deepEqual(yield* inspect('/system/roles'), {
        decision: 'denied',
        reason: '当前授权不允许访问该菜单',
      })
      assert.equal(
        (yield* inspect('/system/users').pipe(Effect.provide(AiCapabilityRegistry.emptyLayer)))
          .decision,
        'unknown',
      )
      yield* db.use((d) =>
        d.update(users).set({ mustChangePassword: true }).where(eq(users.id, userMember)),
      )
      assert.equal((yield* inspect('/system/users')).decision, 'denied')
      yield* db.use((d) =>
        d.update(users).set({ status: 'disabled' }).where(eq(users.id, userMember)),
      )
      assert.deepEqual(yield* inspect('/system/users'), {
        decision: 'denied',
        reason: '账号已停用',
      })
    }).pipe(Effect.provide(services())),
  )

  it.effect('菜单诊断在同一快照中复核查询人，已撤销角色读权时旧主体不能代查', () =>
    Effect.gen(function* () {
      const db = yield* DbService
      yield* db.use((d) =>
        d
          .update(roles)
          .set({ permissions: ['user:read', 'role:read'] })
          .where(eq(roles.id, roleMember)),
      )
      const actor = (yield* loadPrincipalFromDb(userMember, true))!
      const inspect = diagnoseMenuAccess(userMember, '/system/users').pipe(
        Effect.provideService(CurrentActor, actor),
      )
      assert.equal((yield* inspect).decision, 'allowed')
      yield* db.use((d) =>
        d
          .update(roles)
          .set({ permissions: ['user:read'] })
          .where(eq(roles.id, roleMember)),
      )
      assert.equal((yield* Effect.flip(inspect)).code, 'FORBIDDEN')
    }).pipe(Effect.provide(services())),
  )

  it.effect('拒绝范围外成员及越级查询，停用角色参与防越级但不赋予访问权', () =>
    Effect.gen(function* () {
      const admin = (yield* loadPrincipalFromDb(userSuperAdmin))!
      const actor = {
        ...admin,
        isSuperAdmin: false,
        roles: [
          {
            id: SEED_IDS.roleDeptManager,
            code: 'test',
            permissions: ['user:read', 'role:read'] as const,
            dataScope: 'ALL' as const,
            scopeOverrides: [],
            customDepartmentIds: [],
          },
        ],
      }
      const inspect = diagnoseMenuAccess(userMember, '/system/users')
      const outside = yield* Effect.flip(
        inspect.pipe(
          Effect.provideService(CurrentActor, {
            ...actor,
            roles: [{ ...actor.roles[0]!, dataScope: 'SELF_ONLY' }],
          }),
        ),
      )
      assert.equal(outside.code, 'DATA_SCOPE_DENIED')
      assert.equal(
        (yield* inspect.pipe(Effect.provideService(CurrentActor, actor))).decision,
        'allowed',
      )
      const db = yield* DbService
      yield* db.use((d) =>
        d
          .update(roles)
          .set({ status: 'disabled', permissions: ['user:read', 'user:write'] })
          .where(eq(roles.id, roleMember)),
      )
      const elevated = yield* Effect.flip(inspect.pipe(Effect.provideService(CurrentActor, actor)))
      assert.equal(elevated.code, 'FORBIDDEN')
      assert.equal(
        (yield* inspect.pipe(Effect.provideService(CurrentActor, admin))).decision,
        'denied',
      )
    }).pipe(Effect.provide(services())),
  )
})
