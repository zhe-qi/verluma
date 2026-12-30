import { randomBytes, randomUUID } from 'node:crypto'
import process from 'node:process'

import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { updateDepartment } from '#features/departments/service'
import { assignUserRoles, removeUser, updateUser } from '#features/users/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import {
  LogDrainService,
  DEFAULT_LOG_DRAIN_SOURCE,
  type SecurityLogEvent,
} from '#infra/log-drain.layer'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { canAccessRow, resolveDataScope } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { ModuleRegistry, createModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext, type RequestContext } from '#shared/request-context'
import { issueProof, readChallenge } from '#shared/step-up'
import { CurrentTenant, withCurrentTenant } from '#shared/tenant'
import { usersListWhere } from '#shared/users-list-filters'
import { withDirectoryFixture } from '#testing/enterprise-directory-fixture'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import {
  auditLogs,
  departments,
  enterpriseConnectors,
  enterpriseIdentities,
  enterpriseSyncRuns,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'
import { SEED_IDS as ids, seedDatabase } from '@verluma/db/seed'

import type { Mapping } from './logic.ts'
import { moduleManifest, runEnterpriseJob } from './module.ts'
import * as provisioning from './provisioning.ts'
import { readDirectory } from './provisioning.ts'
import { enterpriseLoginEligibility } from './queries.ts'
import {
  connectEnterprise,
  reconcileEnterprise,
  syncEnterprise,
  type DirectoryReader,
} from './service.ts'

const tenantId = randomUUID()
const keyring = { active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }
const env = EnvService.layer({
  NODE_ENV: 'test',
  ADMIN_ORIGIN: 'http://localhost:5173',
  APP_PUBLIC_URL: 'http://localhost:3000',
  BETTER_AUTH_URL: 'http://localhost:3000',
  BETTER_AUTH_SECRET: 'test-secret-for-step-up-test-only',
  DATABASE_URL: 'postgres://localhost/test',
  REDIS_URL: 'redis://localhost',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'test',
  S3_SECRET_ACCESS_KEY: 'test',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  ENTERPRISE_GRANT_TTL_SECONDS: '3600',
  ENTERPRISE_EXPANSION_THRESHOLD: '1',
})
const fixture =
  (phase: 'joined' | 'removed'): DirectoryReader =>
  (app, credentials, query, signal) => {
    if (credentials.appSecret !== 'synthetic-app-secret') {
      throw new Error('凭证解密失败')
    }
    return withDirectoryFixture(app.platform, phase, (input, options) =>
      readDirectory({ ...query, accessToken: input.accessToken }, { ...options, signal }),
    )
  }
// PostgreSQL 模式只用于已迁移、含演示种子的专用临时库，真提交以检查跨事务可见性。
const postgres = process.env['VERLUMA_TEST_ENTERPRISE_DATABASE_URL']
describe('企业身份预览、授权与撤权', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    if (postgres) {
      return
    }
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
    return () => harness.close()
  }, 60000)
  for (const platform of ['dingtalk', 'feishu', 'wecom'] as const) {
    it(`${platform} 从跨部门入职到离职`, async () => {
      const deliveries: (readonly SecurityLogEvent[])[] = []
      const drain = LogDrainService.layerLive({
        source: DEFAULT_LOG_DRAIN_SOURCE,
        adapters: [
          {
            name: 'test',
            deliver: (events) =>
              Effect.sync(() => {
                deliveries.push(events)
              }),
          },
        ],
      })
      const runLifecycle = Effect.gen(function* () {
        const db = yield* DbService
        const actor = yield* loadPrincipalFromDb(ids.userSuperAdmin, true)
        if (!actor) {
          return yield* Effect.die(new Error('测试库缺少本地超管种子'))
        }
        const ctx: RequestContext = {
          authMode: 'cookie',
          traceId: 'enterprise-test',
          user: actor,
          sessionId: randomUUID(),
          ipAddress: null,
          userAgent: null,
        }
        const manager = randomUUID()
        const viewer = randomUUID()
        const mapping: Mapping = {
          roots: ['101', '103'],
          departments: [
            { externalId: '101', departmentId: ids.deptRd },
            { externalId: '103', departmentId: ids.deptOps },
          ],
          allowCreate: true,
          links: [],
          primaryOverrides: [{ subjectId: 'employee-1', externalId: '101' }],
          rules: [
            { id: 'leader', kind: 'leader', externalId: '101', roleId: manager },
            { id: 'role', kind: 'role', externalRoleId: '601', externalId: '101', roleId: manager },
            { id: 'member', kind: 'member', externalId: '103', roleId: viewer },
          ],
        }
        yield* db.use((d) =>
          d.insert(roles).values([
            {
              id: manager,
              name: '研发主管',
              code: manager,
              permissions: ['user:read', 'user:write'],
              dataScope: 'DEPT_AND_CHILDREN',
            },
            {
              id: viewer,
              name: '产品兼职',
              code: viewer,
              permissions: ['user:read'],
              dataScope: 'DEPT_ONLY',
            },
          ]),
        )
        yield* Effect.gen(function* () {
          const id = yield* connectEnterprise(
            { platform, enterpriseId: 'synthetic', appId: randomUUID() },
            keyring,
            { appSecret: 'synthetic-app-secret' },
          )
          const bindings = withCurrentTenant(
            db.use((d) =>
              d
                .select()
                .from(enterpriseIdentities)
                .where(eq(enterpriseIdentities.connectorId, id))
                .orderBy(enterpriseIdentities.subjectId),
            ),
          )
          const reconcile = (read: DirectoryReader) =>
            syncEnterprise(id, { mode: 'reconcile' }, keyring, read)
          const poll = Effect.gen(function* () {
            const result = yield* reconcileEnterprise(id, keyring, undefined, fixture('joined'))
            expect(result.state).toBe('applied')
          })
          const confirm = Effect.fnUntraced(function* (
            rules: Mapping,
            read: DirectoryReader,
            refetch = read,
            afterPreview: typeof poll = Effect.void,
          ) {
            const planned = yield* syncEnterprise(
              id,
              { mode: 'preview', mapping: rules },
              keyring,
              read,
            )
            if (planned.state !== 'preview') {
              return yield* Effect.die(new Error('未生成预览'))
            }
            yield* afterPreview
            const apply = syncEnterprise(
              id,
              { mode: 'apply', mapping: rules, proof: planned.proof },
              keyring,
              refetch,
            )
            const challenge = yield* Effect.flip(apply)
            expect(challenge.code).toBe('STEP_UP_REQUIRED')
            const { ticket } = yield* readChallenge(ctx, challenge.stepUp!.challenge)
            const { proof } = yield* issueProof(ctx, ticket)
            const confirmed = apply.pipe(
              Effect.provideService(CurrentRequestContext, { ...ctx, stepUpProof: proof }),
            )
            const result = yield* confirmed
            expect((yield* Effect.flip(confirmed)).code).toBe('STEP_UP_REQUIRED')
            return result
          })
          const unauthorized = yield* Effect.flip(
            reconcileEnterprise(id, keyring, undefined, fixture('joined')),
          )
          expect(unauthorized.code).toBe('VALIDATION_ERROR')
          const denied = yield* syncEnterprise(
            id,
            {
              mode: 'preview',
              mapping: { ...mapping, links: [{ subjectId: 'employee-1', userId: actor.id }] },
            },
            keyring,
            fixture('joined'),
          )
          expect(denied).toMatchObject({
            state: 'preview',
            summary: [{ conflict: '保护超级管理员' }],
          })
          expect(yield* bindings).toHaveLength(0)
          // 确认必须重读同一份差异。快照变化、配置缺失均不可创建账号或落权。
          expect((yield* confirm(mapping, fixture('joined'), fixture('removed'))).state).toBe(
            'blocked',
          )
          expect(yield* bindings).toHaveLength(0)
          const missingPolicy = yield* Effect.flip(
            reconcile(fixture('joined')).pipe(
              Effect.updateService(EnvService, (config) => ({
                ...config,
                ENTERPRISE_GRANT_TTL_SECONDS: undefined,
              })),
            ),
          )
          expect(missingPolicy.code).toBe('VALIDATION_ERROR')
          const protectedRole = yield* syncEnterprise(
            id,
            {
              mode: 'preview',
              mapping: {
                ...mapping,
                rules: [
                  { kind: 'member', externalId: '101', id: 'super', roleId: ids.roleSuperAdmin },
                ],
              },
            },
            keyring,
            fixture('joined'),
          )
          expect(protectedRole).toMatchObject({
            state: 'preview',
            summary: [{ add: [], unresolved: [id + '/super'] }],
          })
          expect((yield* confirm(mapping, fixture('joined'))).state).toBe('applied')
          const [identity] = yield* bindings
          if (!identity) {
            return yield* Effect.die(new Error('未创建身份'))
          }
          const { userId } = identity
          expect(identity.departmentIds.toSorted()).toEqual([ids.deptRd, ids.deptOps])
          const grants = db.use((d) =>
            d.select().from(userRoles).where(eq(userRoles.userId, userId)),
          )
          expect(yield* grants).toHaveLength(3)
          // 登录只接受有效的部门范围，重复标签不能导致误拒。撤掉部门来源后只回收该规则。
          const checkWecomLogin = Effect.gen(function* () {
            const source = yield* enterpriseLoginEligibility.source(tenantId, id, 3600)
            const account = yield* enterpriseLoginEligibility.binding(
              source!.connector,
              'employee-1',
              3600,
            )
            const login = Effect.fnUntraced(function* (scenario?: 'direct-tag' | 'both-tags') {
              const member = yield* Effect.promise(() =>
                withDirectoryFixture(
                  'wecom',
                  'joined',
                  (input, options) =>
                    readDirectory({ ...input, loginSubjectId: 'employee-1' }, options),
                  { scenario },
                ),
              )
              expect(member.complete).toBe(true)
              const probe = vi
                .spyOn(provisioning, 'readEnterpriseDirectory')
                .mockResolvedValueOnce(member)
              return yield* enterpriseLoginEligibility
                .verify(source!, { appSecret: 'test-secret' }, 'employee-1', account!, 3600)
                .pipe(Effect.ensuring(Effect.sync(() => probe.mockRestore())))
            })
            expect(yield* login()).toMatchObject({ userId })
            expect(yield* login('both-tags')).toMatchObject({ userId })
            expect(yield* login('direct-tag')).toBeNull()
            expect((yield* grants).map((g) => g.sourceId).toSorted()).toEqual([
              id + '/leader',
              id + '/member',
            ])
            expect((yield* confirm(mapping, fixture('joined'))).state).toBe('applied')
          })
          if (platform === 'wecom') {
            yield* checkWecomLogin
          }
          // 在预览和确认之间运行一次无变化的定时核对，不应让管理员重新提交。
          expect((yield* confirm(mapping, fixture('joined'), undefined, poll)).state).toBe(
            'applied',
          )
          // 续期不改变撤权，已确认映射仍需保护，防止从部门页面把连接器置于异常状态。
          const reduced = {
            ...mapping,
            rules: mapping.rules.filter((rule) => rule.id !== 'leader'),
          }
          expect
            .soft((yield* confirm(reduced, fixture('joined'), undefined, poll)).state)
            .toBe('applied')
          expect((yield* confirm(mapping, fixture('joined'))).state).toBe('applied')
          const disable = yield* updateDepartment({ id: ids.deptOps, status: 'disabled' }).pipe(
            Effect.provideService(
              ModuleRegistry,
              createModuleRegistry([moduleManifest], ['enterprise-identity']),
            ),
            Effect.result,
          )
          expect
            .soft(disable)
            .toMatchObject({ _tag: 'Failure', failure: { code: 'DEPENDENCY_IN_USE' } })
          if (disable._tag === 'Success') {
            yield* updateDepartment({ id: ids.deptOps, status: 'active' })
          }
          // 失败可重试，已提交后重放只查询摘要。非钉钉连接器不接受 Stream 事件。
          const event = {
            trigger: 'stream' as const,
            platform: 'dingtalk' as const,
            eventHashes: [randomBytes(32).toString('hex')],
          }
          const events = yield* Effect.gen(function* () {
            const first = reconcileEnterprise(id, keyring, event, async () => ({
              complete: false,
              members: [],
            }))
            if (platform !== 'dingtalk') {
              return [(yield* Effect.flip(first)).code]
            }
            const failed = yield* first
            const applied = yield* reconcileEnterprise(id, keyring, event, fixture('joined'))
            const replay = yield* reconcileEnterprise(id, keyring, event, async () => {
              throw new Error('重投不应再次访问平台')
            })
            return [failed.state, applied.state, replay.state]
          })
          expect(events).toEqual(
            platform === 'dingtalk' ? ['failed', 'applied', 'duplicate'] : ['VALIDATION_ERROR'],
          )
          expect(yield* bindings).toMatchObject([{ userId }])
          expect(yield* grants).toHaveLength(3)
          const check = Effect.fnUntraced(function* (joined: boolean) {
            const user = yield* loadPrincipalFromDb(userId)
            if (!user) {
              return yield* Effect.die(new Error('托管账号缺失'))
            }
            expect(user.username).toHaveLength(28)
            expect(user.departmentId).toBe(ids.deptRd)
            expect(user.departmentIds).toHaveLength(joined ? 2 : 1)
            const product = { departmentId: ids.deptOps, ownerId: actor.id }
            expect(
              canAccessRow(user, 'user:write', {
                departmentId: ids.deptRdBackend,
                ownerId: actor.id,
              }),
            ).toBe(true)
            expect(canAccessRow(user, 'user:read', product)).toBe(joined)
            expect(canAccessRow(user, 'user:write', product)).toBe(false)
            expect(
              canAccessRow(user, 'user:read', {
                departmentId: ids.deptOpsService,
                ownerId: actor.id,
              }),
            ).toBe(false)
            const rows = yield* db.use((d) =>
              d
                .select({ id: users.id })
                .from(users)
                .where(
                  and(
                    eq(users.id, ids.userMember),
                    usersListWhere({}, resolveDataScope(user, 'user:write')),
                  ),
                ),
            )
            expect(rows).toHaveLength(1)
          })
          yield* check(true)
          expect((yield* reconcile(async () => ({ complete: false, members: [] }))).state).toBe(
            'failed',
          )
          yield* check(true)
          yield* db.use((d) =>
            d.insert(userRoles).values({ userId, roleId: manager, departmentId: ids.deptRd }),
          )
          expect((yield* reconcile(fixture('removed'))).state).toBe('applied')
          yield* check(false)
          expect((yield* grants).map((g) => g.source).toSorted()).toEqual(
            [platform, platform, 'manual'].toSorted(),
          )
          expect.soft(yield* reconcile(fixture('joined'))).toMatchObject({
            state: 'blocked',
            summary: [{ outcome: 'held', blocked: true, add: [], departmentIds: [ids.deptRd] }],
          })
          yield* check(false)
          const sessions = yield* SessionStoreService
          const sessionId = randomUUID()
          yield* sessions.seedSession({
            id: sessionId,
            userId,
            token: sessionId,
            ipAddress: null,
            userAgent: null,
            expiresAt: (yield* currentInstant).add({ seconds: 3600 }),
          })
          const inactive =
            (status: 'left' | 'out_of_scope'): DirectoryReader =>
            async () => ({
              complete: true,
              members: [
                {
                  subjectId: 'employee-1',
                  status,
                  primaryId: null,
                  departmentIds: [],
                  leaderDepartmentIds: [],
                  roles: [],
                },
              ],
            })
          const wrongTenant = yield* Effect.flip(
            reconcile(fixture('joined')).pipe(
              Effect.provideService(CurrentTenant, { tenantId: randomUUID() }),
            ),
          )
          expect(wrongTenant.code).toBe('NOT_FOUND')
          // 模拟读请求期间租约失效，新持有者已抢占下一版本。
          const fenced = yield* reconcile(async (...args) => {
            await Effect.runPromise(
              withCurrentTenant(
                db.use((d) =>
                  d
                    .update(enterpriseConnectors)
                    .set({ version: 999n })
                    .where(eq(enterpriseConnectors.id, id)),
                ),
              ).pipe(
                Effect.provideService(DbService, db),
                Effect.provideService(CurrentTenant, { tenantId }),
              ),
            )
            return inactive('left')(...args)
          })
          expect(fenced.state).toBe('blocked')
          expect(yield* sessions.findSessionById(sessionId)).not.toBeNull()
          yield* reconcile(inactive('out_of_scope'))
          expect(yield* sessions.findSessionById(sessionId)).toBeNull()
          expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(false)
          expect(yield* grants).toMatchObject([{ source: 'manual' }])
          yield* reconcile(async (app, _credentials, query, signal) =>
            withDirectoryFixture(
              app.platform,
              'joined',
              (input, options) =>
                readDirectory(
                  {
                    ...query,
                    accessToken: input.accessToken,
                    dingtalkHrm: app.platform === 'dingtalk',
                  },
                  { ...options, signal },
                ),
              { scenario: 'left' },
            ),
          )
          yield* reconcile(fixture('joined'))
          expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(true)
          expect(yield* bindings).toMatchObject([{ userId, status: 'left' }])
          const logs = yield* db.use((d) =>
            d.select().from(auditLogs).where(eq(auditLogs.resourceId, userId)),
          )
          expect(logs.length).toBeGreaterThanOrEqual(3)
          expect(JSON.stringify(logs)).not.toContain('synthetic-app-secret')

          // 本地账号由管理员显式关联。来源离职不接管其本地凭据、任职或独立授权。
          const memberId = ids.userMember
          const linked: DirectoryReader = async (...args) => {
            const joined = await fixture('joined')(...args)
            const inactiveEmployee = await inactive('left')(...args)
            return {
              ...joined,
              members: [
                ...inactiveEmployee.members,
                ...joined.members.map((m) => ({ ...m, subjectId: 'linked' })),
              ],
            }
          }
          const localMapping = {
            ...mapping,
            links: [{ subjectId: 'linked', userId: memberId }],
            primaryOverrides: [
              ...mapping.primaryOverrides,
              { subjectId: 'linked', externalId: '101' },
            ],
          }
          expect((yield* confirm(localMapping, linked)).state).toBe('applied')
          const linkedAgain: DirectoryReader = (app, credentials, query, signal) =>
            linked(app, credentials, { ...query, trackedSubjectIds: [] }, signal)
          const cleared = { ...localMapping, links: [], allowCreate: false }
          expect(
            (yield* syncEnterprise(
              id,
              { mode: 'preview', mapping: { ...cleared, excluded: ['employee-1'] } },
              keyring,
              linkedAgain,
            )).state,
          ).toBe('blocked')
          expect.soft(yield* confirm(cleared, linkedAgain)).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({
                subjectId: 'linked',
                boundUserId: memberId,
                userId: memberId,
              }),
            ]),
          })
          const linkSession = randomUUID()
          const store = yield* SessionStoreService
          yield* store.seedSession({
            id: linkSession,
            userId: memberId,
            token: linkSession,
            ipAddress: null,
            userAgent: null,
            expiresAt: (yield* currentInstant).add({ seconds: 3600 }),
          })
          const unlinked = yield* confirm(
            { ...cleared, allowCreate: true, excluded: ['linked'] },
            linkedAgain,
          )
          expect.soft(unlinked).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({
                subjectId: 'linked',
                unlinking: true,
                removedGrants: expect.arrayContaining([
                  expect.objectContaining({ roleId: manager }),
                ]),
              }),
            ]),
          })
          expect.soft(unlinked).not.toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'linked', boundUserId: memberId }),
            ]),
          })
          yield* reconcile(linkedAgain)
          expect.soft((yield* bindings).some((b) => b.subjectId === 'linked')).toBe(false)
          expect.soft(yield* store.findSessionById(linkSession)).toBeNull()
          const detached = yield* loadPrincipalFromDb(memberId, true)
          expect.soft(detached?.roles.some((r) => r.id === manager)).toBe(false)
          expect.soft(detached?.roles.some((r) => r.id === ids.roleMember)).toBe(true)
          expect((yield* confirm(localMapping, linkedAgain)).state).toBe('applied')
          const local = yield* loadPrincipalFromDb(memberId, true)
          expect(local?.roles.some((role) => role.id === manager)).toBe(true)
          expect(local?.departmentIds).toEqual([ids.deptRd])
          // 本地停用不能让离职撤权失效。重新启用后仍只保留独立手动授权。
          yield* updateUser({ id: memberId, status: 'disabled' })
          const leftLocal = yield* reconcile(async (...args) => {
            const left = await inactive('left')(...args)
            return {
              ...left,
              members: [
                ...left.members,
                ...left.members.map((m) => ({ ...m, subjectId: 'linked' })),
              ],
            }
          })
          expect.soft(leftLocal).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({
                subjectId: 'linked',
                outcome: 'applied',
                removedGrants: expect.arrayContaining([
                  expect.objectContaining({
                    roleId: manager,
                    roleName: '研发主管',
                    departmentId: ids.deptRd,
                    departmentName: expect.any(String),
                  }),
                ]),
              }),
            ]),
          })
          expect
            .soft((yield* bindings).find((row) => row.subjectId === 'linked')?.status)
            .toBe('left')
          yield* updateUser({ id: memberId, status: 'active' })
          const revoked = yield* loadPrincipalFromDb(memberId, true)
          expect(revoked).toMatchObject({
            isDisabled: false,
            departmentIds: [ids.deptRd],
            enterpriseManaged: false,
          })
          expect.soft(revoked?.roles.some((role) => role.id === manager)).toBe(false)
          expect(revoked?.roles.some((role) => role.id === ids.roleMember)).toBe(true)

          // 只有离职记录与重新在职的身份一致，才允许人工复验后恢复。一次性指令不会随映射持久生效。
          const returning: DirectoryReader = async (...args) => {
            // 合成的其他成员在下面显式追加，不让回环服务再为同一标识补一条范围外记录。
            const [app, credentials, query, signal] = args
            const joined = await fixture('joined')(
              app,
              credentials,
              { ...query, trackedSubjectIds: [] },
              signal,
            )
            const left = await inactive('left')(...args)
            return {
              ...joined,
              members: [
                ...joined.members,
                ...left.members.map((m) => ({ ...m, subjectId: 'linked' })),
              ],
            }
          }
          const candidate = yield* syncEnterprise(
            id,
            { mode: 'preview', mapping: localMapping },
            keyring,
            returning,
          )
          expect(candidate).toMatchObject({
            state: 'preview',
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'employee-1', canReactivate: true }),
            ]),
          })
          const blockedRehire = yield* confirm(
            { ...localMapping, reactivate: ['employee-1'] },
            returning,
          )
          expect(blockedRehire).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({
                subjectId: 'employee-1',
                conflict: expect.stringContaining('复核旧授权'),
                userId,
                manualReview: [{ roleId: manager, roleCode: manager, departmentId: ids.deptRd }],
              }),
            ]),
          })
          expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(true)
          // 管理员先移除离职前保留的独立手动授权，才能接受新的部门任职。
          yield* assignUserRoles({
            id: userId,
            departmentId: ids.deptRd,
            addRoleIds: [],
            removeRoleIds: [manager],
          })
          // 账号级授权不依赖部门。复职也不能在没有复核的情况下恢复它。
          yield* db.use((d) => d.insert(userRoles).values({ userId, roleId: ids.roleMember }))
          const globalRehire = yield* syncEnterprise(
            id,
            { mode: 'preview', mapping: { ...localMapping, reactivate: ['employee-1'] } },
            keyring,
            returning,
          )
          expect(globalRehire).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({
                subjectId: 'employee-1',
                conflict: expect.stringContaining('复核旧授权'),
                manualReview: [
                  expect.objectContaining({ roleId: ids.roleMember, departmentId: null }),
                ],
              }),
            ]),
          })
          yield* assignUserRoles({ id: userId, addRoleIds: [], removeRoleIds: [ids.roleMember] })
          const rehire = yield* confirm({ ...localMapping, reactivate: ['employee-1'] }, returning)
          expect(rehire).toMatchObject({
            state: 'applied',
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'employee-1', reactivating: true }),
            ]),
          })
          expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(false)
          const plusTwo: DirectoryReader = async (...args) => {
            const joined = await returning(...args)
            const employee = joined.members[0]!
            return {
              ...joined,
              members: [
                ...joined.members,
                ...['a', 'b'].map((subjectId) => ({ ...employee, subjectId, primaryId: '101' })),
              ],
            }
          }
          // 扩权待审时，本轮核验过的老员工仍可登录。只核对一人不能刷新整轮成功时间。
          const age = withCurrentTenant(
            Effect.gen(function* () {
              yield* db.use((d) =>
                d
                  .update(enterpriseConnectors)
                  .set({ lastSuccessAt: sql`now()-interval '2 hours'` })
                  .where(eq(enterpriseConnectors.id, id)),
              )
              yield* db.use((d) =>
                d
                  .update(enterpriseIdentities)
                  .set({ verifiedAt: sql`now()-interval '2 hours'` })
                  .where(eq(enterpriseIdentities.connectorId, id)),
              )
            }),
          )
          const eligible = enterpriseLoginEligibility.source(tenantId, id, 3600)
          yield* age
          expect(yield* eligible).toBeNull()
          expect((yield* reconcile(plusTwo)).state).toBe('blocked')
          expect.soft(yield* eligible).not.toBeNull()
          expect(yield* bindings).toHaveLength(2)
          yield* age
          yield* syncEnterprise(
            id,
            { mode: 'reconcile', subjectId: 'employee-1' },
            keyring,
            plusTwo,
          )
          const fresh = yield* eligible
          expect(fresh).not.toBeNull()
          expect
            .soft(
              Temporal.Instant.compare(
                fresh!.connector.lastSuccessAt!.add({ seconds: 3600 }),
                yield* currentInstant,
              ),
            )
            .toBeLessThan(0)
          expect(
            yield* enterpriseLoginEligibility.binding(fresh!.connector, 'employee-1', 3600),
          ).toMatchObject({ userId })
          expect(yield* enterpriseLoginEligibility.binding(fresh!.connector, 'a', 3600)).toBeNull()
          expect(
            yield* enterpriseLoginEligibility.binding(fresh!.connector, 'linked', 3600),
          ).toBeNull()
          const checkRowAccess = Effect.gen(function* () {
            yield* age
            const partial = yield* reconcile(async (...args) => {
              const current = await plusTwo(...args)
              return {
                complete: false,
                unavailableSubjectIds: ['linked'],
                members: current.members.filter((m) => m.subjectId !== 'linked'),
              }
            })
            expect.soft(partial).toMatchObject({
              state: 'blocked',
              reason: expect.stringContaining('权限'),
              summary: expect.arrayContaining([
                expect.objectContaining({ subjectId: 'linked', outcome: 'skipped' }),
              ]),
            })
            expect.soft(yield* eligible).not.toBeNull()
            expect(yield* bindings).toHaveLength(2)
            const untouched = (yield* bindings).find((b) => b.subjectId === 'linked')!
            expect(
              Temporal.Instant.compare(
                untouched.verifiedAt.add({ seconds: 3600 }),
                yield* currentInstant,
              ),
            ).toBeLessThan(0)
          })
          if (platform === 'feishu') {
            yield* checkRowAccess
          }
          // 只核对一人也不能绕开扩权阈值。
          const one = yield* syncEnterprise(
            id,
            { mode: 'reconcile', trigger: 'manual', subjectId: 'a' },
            keyring,
            plusTwo,
          )
          expect.soft(one).toMatchObject({
            state: 'blocked',
            summary: [{ subjectId: 'a', outcome: 'held', blocked: true, add: [] }],
          })
          expect(yield* bindings).toHaveLength(2)
          // 第二个账号写入审计失败，关系和检查点一起回滚，恢复时从第二个账号开始。
          const audit = yield* AuditService
          let writes = 0
          const interruptSecond = (rules: Mapping) =>
            confirm(rules, plusTwo).pipe(
              Effect.updateService(EnvService, (value) => ({
                ...value,
                ENTERPRISE_SYNC_BATCH_SIZE: 1,
              })),
              Effect.provideService(AuditService, {
                record: (resource, details, batch) =>
                  ++writes === 2
                    ? Effect.fail(appError('INTERNAL_SERVER_ERROR'))
                    : audit.record(resource, details, batch),
              }),
            )
          deliveries.length = 0
          const broken = yield* interruptSecond(localMapping)
          expect(
            deliveries.flat().filter((event) => event.action === 'user:assign-roles'),
          ).toHaveLength(1)
          expect(broken.state).toBe('blocked')
          const run = withCurrentTenant(
            db.use((d) =>
              d
                .select()
                .from(enterpriseSyncRuns)
                .where(
                  and(
                    eq(enterpriseSyncRuns.connectorId, id),
                    eq(enterpriseSyncRuns.state, 'running'),
                  ),
                ),
            ),
          )
          const pending = yield* run
          expect(pending).toMatchObject([
            {
              report: { processed: 1, total: 4, summary: [{ subjectId: 'a', outcome: 'applied' }] },
            },
          ])
          const version = String(pending[0]!.version)
          const partial = yield* bindings
          expect(partial.map((b) => b.subjectId)).toEqual(['a', 'employee-1', 'linked'])
          const first = partial[0]!
          const resume = (read: DirectoryReader) =>
            syncEnterprise(id, { mode: 'resume', version }, keyring, read)
          // 缺失刚提交的 a 时快照不完整。完整快照中的未处理成员 b 如有变化，也不能沿用旧确认。
          expect((yield* resume(returning)).state).toBe('failed')
          const changedSnapshot: DirectoryReader = async (...args) => {
            const value = await plusTwo(...args)
            return {
              ...value,
              members: value.members.map((m) =>
                m.subjectId === 'b' ? { ...m, leaderDepartmentIds: [] } : m,
              ),
            }
          }
          expect((yield* resume(changedSnapshot)).state).toBe('blocked')
          expect(yield* run).toMatchObject([{ report: { processed: 1 } }])
          expect((yield* resume(plusTwo)).state).toBe('applied')
          expect(yield* run).toHaveLength(0)
          const complete = yield* bindings
          expect(complete).toHaveLength(4)
          expect(complete[0]).toEqual(first)
          expect((yield* Effect.flip(resume(plusTwo))).code).toBe('VALIDATION_ERROR')
          // 新映射首批已撤权、第二批失败。阈值大于待扩权人数时核对仍不能重放旧映射。
          yield* Effect.gen(function* () {
            writes = 0
            const revoking = {
              ...localMapping,
              rules: mapping.rules.filter((rule) => rule.roleId !== viewer),
            }
            expect((yield* interruptSecond(revoking)).state).toBe('blocked')
            const [incomplete] = yield* run
            const hasViewer = loadPrincipalFromDb(first.userId, true).pipe(
              Effect.map((principal) => principal?.roles.some((r) => r.id === viewer)),
            )
            expect(yield* hasViewer).toBe(false)
            for (const task of [
              reconcileEnterprise(id, keyring, undefined, plusTwo),
              reconcileEnterprise(
                id,
                keyring,
                {
                  ...event,
                  platform,
                  trigger: 'callback',
                  eventHashes: [randomBytes(32).toString('hex')],
                },
                plusTwo,
              ),
              reconcile(plusTwo),
            ]) {
              expect.soft((yield* task).state).toBe('blocked')
              expect.soft(yield* hasViewer).toBe(false)
            }
            const continued = yield* syncEnterprise(
              id,
              { mode: 'resume', version: String(incomplete!.version) },
              keyring,
              plusTwo,
            ).pipe(Effect.result)
            expect.soft(continued).toMatchObject({ _tag: 'Success', success: { state: 'applied' } })
          }).pipe(
            Effect.updateService(EnvService, (value) => ({
              ...value,
              ENTERPRISE_EXPANSION_THRESHOLD: 10,
            })),
          )
          // 离职时本地兼职没有替代主部门，保留归属供核对，但仍须写入离职状态。
          yield* updateUser({ id: first.userId, addDepartmentIds: [ids.deptRdBackend] })
          const beforeLeave = yield* bindings
          const leaveA: DirectoryReader = async (...args) => {
            const current = await plusTwo(...args)
            return {
              ...current,
              members: current.members.map((m) =>
                m.subjectId === 'a' ? { ...m, status: 'left' as const } : m,
              ),
            }
          }
          expect(
            yield* syncEnterprise(
              id,
              { mode: 'reconcile', trigger: 'manual', subjectId: 'a' },
              keyring,
              leaveA,
            ),
          ).toMatchObject({ state: 'applied', summary: [{ subjectId: 'a', status: 'left' }] })
          expect((yield* bindings).find((b) => b.subjectId === 'b')).toEqual(
            beforeLeave.find((b) => b.subjectId === 'b'),
          )
          expect((yield* loadPrincipalFromDb(first.userId, true))?.isDisabled).toBe(true)
          expect.soft((yield* bindings).find((b) => b.subjectId === 'a')?.status).toBe('left')
          expect
            .soft((yield* loadPrincipalFromDb(first.userId, true))?.departmentIds)
            .toContain(ids.deptRdBackend)
          const previewReturn = yield* syncEnterprise(
            id,
            { mode: 'preview', mapping: localMapping },
            keyring,
            plusTwo,
          )
          expect.soft(previewReturn).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'a', canReactivate: true }),
            ]),
          })

          // 按原部门核对时也要找到已经调出的成员，但不应改动从未在这个部门任职的账号。
          const dropB: DirectoryReader = async (...args) => {
            const current = await leaveA(...args)
            return {
              ...current,
              members: current.members.map((m) =>
                m.subjectId === 'b'
                  ? { ...m, departmentIds: ['101'], leaderDepartmentIds: ['101'] }
                  : m,
              ),
            }
          }
          const department = yield* syncEnterprise(
            id,
            { mode: 'reconcile', trigger: 'manual', externalDepartmentId: '103' },
            keyring,
            dropB,
          )
          expect(department).toMatchObject({
            state: 'applied',
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'b', departmentIds: [ids.deptRd] }),
            ]),
          })
          expect(department).toMatchObject({
            summary: expect.not.arrayContaining([expect.objectContaining({ subjectId: 'linked' })]),
          })
          const moved = complete.find((item) => item.subjectId === 'b')!
          expect((yield* loadPrincipalFromDb(moved.userId, true))?.departmentIds).toEqual([
            ids.deptRd,
          ])
          deliveries.length = 0
          const rejoinA = yield* confirm({ ...localMapping, reactivate: ['a'] }, plusTwo)
          const assignments = deliveries.filter((batch) =>
            batch.some((event) => event.action === 'user:assign-roles'),
          )
          expect(assignments).toHaveLength(1)
          expect(assignments[0]!.map((event) => event.target?.id)).toEqual(
            complete.filter((item) => item.subjectId !== 'linked').map((item) => item.userId),
          )
          expect(rejoinA).toMatchObject({
            state: 'applied',
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'a', outcome: 'applied', reactivating: true }),
            ]),
          })
          expect((yield* loadPrincipalFromDb(first.userId, true))?.departmentIds).toContain(
            ids.deptRdBackend,
          )
          // 模拟旧库中已损坏的无关映射。缺少个人证据时不得离职，也不能续期或扩权。
          const brokenMapping = {
            ...localMapping,
            departments: [
              ...localMapping.departments,
              { externalId: 'unused', departmentId: ids.deptLegal },
            ],
          }
          expect((yield* confirm(brokenMapping, plusTwo)).state).toBe('applied')
          const oldDepartment = (status: 'active' | 'disabled') =>
            db.use((d) =>
              d.update(departments).set({ status }).where(eq(departments.id, ids.deptLegal)),
            )
          yield* oldDepartment('disabled')
          const targeted = (read: DirectoryReader) =>
            syncEnterprise(id, { mode: 'reconcile', subjectId: 'a' }, keyring, read)
          expect((yield* targeted(async () => ({ complete: false, members: [] }))).state).toBe(
            'failed',
          )
          expect((yield* loadPrincipalFromDb(first.userId, true))?.isDisabled).toBe(false)
          const former = (yield* bindings).find((b) => b.subjectId === 'a')!
          const localRole = randomUUID()
          yield* db.use((d) =>
            d.insert(userRoles).values({
              userId: first.userId,
              roleId: manager,
              departmentId: ids.deptRd,
              source: 'manual',
              id: localRole,
            }),
          )
          const activeSession = randomUUID()
          yield* store.seedSession({
            id: activeSession,
            userId: first.userId,
            token: activeSession,
            ipAddress: null,
            userAgent: null,
            expiresAt: (yield* currentInstant).add({ seconds: 3600 }),
          })
          yield* targeted(plusTwo)
          expect((yield* bindings).find((b) => b.subjectId === 'a')).toEqual(former)
          const withdrawal = yield* targeted(leaveA)
          expect.soft(withdrawal).toMatchObject({ summary: [{ subjectId: 'a', status: 'left' }] })
          expect.soft((yield* loadPrincipalFromDb(first.userId, true))?.isDisabled).toBe(true)
          expect.soft(yield* store.findSessionById(activeSession)).toBeNull()
          const remains = yield* db.use((d) =>
            d.select().from(userRoles).where(eq(userRoles.userId, first.userId)),
          )
          expect.soft(remains).toMatchObject([{ id: localRole }])
          expect
            .soft(
              yield* db.use((d) =>
                d.select().from(auditLogs).where(eq(auditLogs.resourceId, first.userId)),
              ),
            )
            .toContainEqual(
              expect.objectContaining({
                afterSnapshot: expect.objectContaining({ status: 'left', trigger: 'manual' }),
              }),
            )
          yield* oldDepartment('active')
          yield* db.use((d) => d.delete(userRoles).where(eq(userRoles.id, localRole)))
          expect((yield* confirm({ ...localMapping, reactivate: ['a'] }, plusTwo)).state).toBe(
            'applied',
          )
          // 必须额外明确解除人工停用，定时任务和普通复职都不能代替该操作。
          yield* updateUser({ id: moved.userId, status: 'disabled' })
          const leaveB: DirectoryReader = async (...args) => {
            const current = await plusTwo(...args)
            return {
              ...current,
              members: current.members.map((m) =>
                m.subjectId === 'b' ? { ...m, status: 'left' as const } : m,
              ),
            }
          }
          yield* reconcile(leaveB)
          yield* reconcile(plusTwo)
          const release = yield* syncEnterprise(
            id,
            { mode: 'preview', mapping: localMapping },
            keyring,
            plusTwo,
          )
          expect.soft(release).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'b', canReleaseHold: true }),
            ]),
          })
          expect((yield* loadPrincipalFromDb(moved.userId, true))?.isDisabled).toBe(true)
          expect
            .soft(yield* confirm({ ...localMapping, releaseHold: ['b'] }, plusTwo))
            .toMatchObject({
              summary: expect.arrayContaining([
                expect.objectContaining({ subjectId: 'b', reactivating: true }),
              ]),
            })
          expect.soft((yield* loadPrincipalFromDb(moved.userId, true))?.isDisabled).toBe(false)
          // 批次中断期间仍能处理新离职。不能把管理员此前的手动停用改为允许复职。
          writes = 0
          expect((yield* interruptSecond({ ...localMapping, rules: [] })).state).toBe('blocked')
          yield* updateUser({ id: moved.userId, status: 'disabled' })
          const leaveWhilePending: DirectoryReader = async (...args) => {
            const current = await plusTwo(...args)
            return {
              ...current,
              members: current.members.map((m) =>
                m.subjectId === 'b' || m.subjectId === 'employee-1'
                  ? { ...m, status: 'left' as const }
                  : m,
              ),
            }
          }
          expect(
            (yield* reconcileEnterprise(id, keyring, undefined, leaveWhilePending)).state,
          ).toBe('blocked')
          expect((yield* loadPrincipalFromDb(userId, true))?.isDisabled).toBe(true)
          expect(yield* grants).toHaveLength(0)
          const manualHold = yield* syncEnterprise(
            id,
            { mode: 'preview', mapping: { ...localMapping, reactivate: ['b'] } },
            keyring,
            plusTwo,
          )
          expect(manualHold).toMatchObject({
            summary: expect.arrayContaining([
              expect.objectContaining({ subjectId: 'b', conflict: '账号不存在或已停用' }),
            ]),
          })
          // 新预览让旧确认无法续跑，仍不得回退到更早的成功映射。
          const afterPreview = yield* reconcile(plusTwo).pipe(
            Effect.updateService(EnvService, (value) => ({
              ...value,
              ENTERPRISE_EXPANSION_THRESHOLD: 10,
            })),
          )
          expect(afterPreview.state).toBe('blocked')
          expect(
            (yield* loadPrincipalFromDb(first.userId, true))?.roles.some((r) => r.id === viewer),
          ).toBe(false)

          const job = {
            tenantId,
            connectorId: id,
            intervalSeconds: 300,
            dingtalkStream: false,
            feishuStream: false,
          }
          const entered = Promise.withResolvers<void>()
          let cancelled = false
          const waitForClose: DirectoryReader = (_app, _credentials, _query, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  cancelled = true
                  reject(new Error('停止'))
                },
                { once: true },
              )
              entered.resolve()
            })
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.forkScoped(runEnterpriseJob(job, keyring, waitForClose))
              yield* Effect.promise(() => entered.promise).pipe(Effect.timeout('5 seconds'))
            }),
          )
          expect(cancelled).toBe(true)
          // 删除不自动转移企业身份，管理员仍可通过预览和确认释放旧绑定。
          yield* removeUser(first.userId)

          const detachDeleted = { ...cleared, excluded: ['a'] }
          expect((yield* confirm(detachDeleted, plusTwo)).state).toBe('applied')
          expect((yield* bindings).map((b) => b.subjectId)).toEqual(['b', 'employee-1', 'linked'])
        }).pipe(
          Effect.provideService(CurrentActor, actor),
          Effect.provideService(CurrentRequestContext, ctx),
        )
      })
      const database = postgres ? DbService.layerPostgres(postgres) : harness.dbLayer
      const redis = redisLayerStub()
      const layer = Layer.mergeAll(
        database,
        redis,
        env,
        AuthzService.layer.pipe(Layer.provide(redis)),
        SessionStoreService.layer.pipe(Layer.provide(database)),
        AuditService.layerLive.pipe(Layer.provide(Layer.merge(database, drain))),
      )
      await Effect.runPromise(
        runLifecycle.pipe(
          Effect.provideService(CurrentTenant, { tenantId }),
          Effect.provide(layer),
        ),
      )
    }, 60000)
  }
})
