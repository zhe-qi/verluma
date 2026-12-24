import { readFile } from 'node:fs/promises'
import { parseEnv as parseDotEnv } from 'node:util'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService, parseEnv, type AppEnv } from '#infra/env'
import { SessionStoreService } from '#infra/session-store'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { AdminUserSchema } from '@verluma/contract'
import { roles, userRoles, users } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { diagnoseAccess, getUserById, updateUser } from './service.ts'

let harness: PgliteTestHarness
let env: AppEnv
beforeAll(async () => {
  env = parseEnv(parseDotEnv(await readFile(resolveWorkspacePath('.env.example'), 'utf8')))
  harness = await createPgliteTestHarness()
  await seedDatabase(drizzle({ client: harness.pg }))
  return () => harness.close()
})

it.effect('用户记录诊断与实际读写一致，区分来源、撤权、禁止自停用和越级', () =>
  Effect.gen(function* () {
    const db = yield* DbService
    const { userSuperAdmin, userMember, roleMember } = SEED_IDS
    const admin = (yield* loadPrincipalFromDb(userSuperAdmin, true))!
    const [peer] = yield* db.use((d) =>
      d.insert(users).values({ name: '目标用户', username: 'scope_peer' }).returning(),
    )
    const targetUserId = peer!.id
    yield* db.use((d) =>
      d
        .update(roles)
        .set({
          permissions: ['user:read', 'user:write'],
          scopeOverrides: [{ permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] }],
        })
        .where(eq(roles.id, roleMember)),
    )
    const [extra] = yield* db.use((d) =>
      d
        .insert(roles)
        .values({
          name: '额外只读',
          code: 'extra_reader',
          permissions: ['user:read'],
          dataScope: 'ALL',
        })
        .returning(),
    )
    yield* db.use((d) => d.insert(userRoles).values({ userId: userMember, roleId: extra!.id }))
    const member = (yield* loadPrincipalFromDb(userMember, true))!
    const inspect = (operation: 'read' | 'update' | 'disable', target = targetUserId) =>
      diagnoseAccess({ id: userMember, targetUserId: target, operation }).pipe(
        Effect.provideService(CurrentActor, admin),
      )
    const read = yield* inspect('read')
    assert.isTrue(read.allowed)
    assert.sameMembers(
      read.sources.filter((source) => source.matched).map((source) => source.roleCode),
      ['member', 'extra_reader'],
    )
    assert.equal(read.sources.find((s) => s.roleCode === 'member')?.overridden, true)
    assert.equal(
      (yield* getUserById(targetUserId).pipe(Effect.provideService(CurrentActor, member))).id,
      targetUserId,
    )
    const hidden = yield* getUserById(userSuperAdmin).pipe(
      Effect.provideService(CurrentActor, member),
    )
    assert.isTrue(hidden.roleBindingsHidden)
    assert.isEmpty(hidden.roleCodes)
    assert.isEmpty(hidden.roleIds)
    assert.equal((yield* inspect('update')).reason, 'out_of_scope')
    const patch = updateUser({ id: targetUserId, name: '测试修改' }).pipe(
      Effect.provideService(CurrentActor, member),
    )
    assert.equal((yield* Effect.flip(patch)).code, 'DATA_SCOPE_DENIED')
    assert.equal(
      (yield* getUserById(targetUserId).pipe(Effect.provideService(CurrentActor, admin))).name,
      '目标用户',
    )
    assert.equal((yield* inspect('disable', userMember)).reason, 'business_rule')
    assert.equal((yield* inspect('update', userSuperAdmin)).reason, 'higher_authority')
    const denied = yield* Effect.flip(
      diagnoseAccess({ id: userSuperAdmin, targetUserId, operation: 'read' }).pipe(
        Effect.provideService(CurrentActor, member),
      ),
    )
    assert.equal(denied.code, 'FORBIDDEN')
    yield* db.use((d) =>
      d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, roleMember)),
    )
    assert.equal((yield* inspect('update')).reason, 'missing_permission')
    assert.deepEqual(
      (yield* inspect('read')).sources.map((source) => source.roleCode),
      ['extra_reader'],
    )
    yield* db.use((d) =>
      d
        .update(roles)
        .set({ status: 'active', dataScope: 'ALL', scopeOverrides: [] })
        .where(eq(roles.id, roleMember)),
    )
    assert.isTrue((yield* inspect('update')).allowed)
    assert.include(AdminUserSchema.parse(yield* patch), {
      name: '测试修改',
      roleBindingsHidden: true,
    })
    yield* db.use((d) => d.update(roles).set({ status: 'disabled' }).where(eq(roles.id, extra!.id)))
    yield* db.use((d) =>
      d
        .update(roles)
        .set({
          scopeOverrides: [
            { permission: 'user:read', dataScope: 'SELF_ONLY', customDepartmentIds: [] },
          ],
        })
        .where(eq(roles.id, roleMember)),
    )
    assert.equal((yield* inspect('read')).reason, 'out_of_scope')
    assert.isTrue((yield* inspect('update')).allowed)
    assert.deepEqual(yield* patch, { id: targetUserId })
    yield* db.use((d) =>
      d.update(users).set({ status: 'disabled' }).where(eq(users.id, userMember)),
    )
    assert.equal((yield* inspect('read')).reason, 'disabled')
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        harness.dbLayer,
        AuthzService.layer,
        Layer.succeed(EnvService, env),
        auditLayerStub(),
        SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      ),
    ),
  ),
)
