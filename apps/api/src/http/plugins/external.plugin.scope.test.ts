import { createHash, randomUUID } from 'node:crypto'

import { hashPassword } from 'better-auth/crypto'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthService } from '#infra/auth.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { ExternalAuthority } from '#infra/external-authority'
import { parseExternalConfig } from '#infra/external-config'
import { makeExternalOAuth } from '#infra/external-oauth'
import { registerExternalClients } from '#infra/external-register'
import { SessionStoreService } from '#infra/session-store'
import { setUserDepartment } from '#shared/data-scope/strategy'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/index'
import { insertTestUsersAsync } from '#testing/user-membership'
import { accounts, roles, userRoles } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { authPlugin } from './auth.plugin.ts'
import { externalPlugin } from './external.plugin.ts'

// 仅补充单行和列表测试查询。角色关联、注册声明、授权、审计按生产路径执行。
vi.mock('../../composition/external.gen.ts', async () => {
  const { Effect } = await import('effect')
  const { z } = await import('zod')
  const { UuidSchema } = await import('@verluma/contract')
  const { SEED_IDS } = await import('@verluma/db/seed')
  const { defineAgentQuery } = await import('#shared/agent-query')
  const { agentQuery } = await import('#features/roles/agent')
  const { getUserById, listUsers } = await import('#features/users/service')
  const permission = { required: 'user:read', external: true, resource: 'external' } as const
  const page = { pageSize: 1, sortBy: 'name', sortOrder: 'asc' } as const
  const roleId = SEED_IDS.roleDeptManager
  const fields = { ids: z.array(UuidSchema), total: z.int() }
  const project = (data: { items: { id: string }[]; pagination: { total: number } }) => ({
    ids: data.items.map((user) => user.id),
    total: data.pagination.total,
  })
  return {
    externalQueries: [
      defineAgentQuery({
        ...permission,
        name: 'scopeList',
        description: '按角色筛选合成员工',
        shape: { page: z.int().min(1) },
        output: fields,
        execute: (input) => Effect.map(listUsers({ ...page, roleId, ...input }), project),
      }),
      defineAgentQuery({
        ...permission,
        name: 'scopeOne',
        description: '核对合成员工',
        shape: { id: UuidSchema },
        output: { id: UuidSchema },
        execute: ({ id }) => getUserById(id),
      }),
      agentQuery,
    ],
    externalRegistrars: [],
    externalSkills: [],
  }
})

it.skipIf(!hasDepartmentScope)(
  '同一客户端的两名员工分别按部门查询，调岗后列表、总数、详情和关联成员均复查',
  async () => {
    const harness = await createPgliteTestHarness()
    const origin = 'http://localhost:3000'
    const env = {
      NODE_ENV: 'test',
      APP_PUBLIC_URL: origin,
      ADMIN_ORIGIN: origin,
      BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    } as const
    const source = {
      EXTERNAL_ENABLED: 'true',
      EXTERNAL_CLIENTS: JSON.stringify([
        {
          clientId: 'scope-fixture',
          name: '合成数据测试',
          redirectUris: ['http://127.0.0.1:47171/callback'],
          scopes: ['user:read', 'role:read'],
        },
      ]),
    }
    const config = parseExternalConfig(env, source)!
    const runtime = ManagedRuntime.make(
      AuthService.layerLive(env, makeExternalOAuth(env, source)).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            harness.dbLayer,
            SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
            AuthzService.layer,
            AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
            redisLayerStub(),
            Layer.succeed(ExternalAuthority, config),
          ),
        ),
      ),
    )
    const app = Fastify()
    const db = drizzle({ client: harness.pg })
    const { roleMember, roleDeptManager, deptRd, deptOps } = SEED_IDS
    const userMember = randomUUID()
    const other = randomUUID()
    const password = 'Test-only-' + randomUUID()
    const login = async (username: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/username',
        headers: { origin },
        payload: { username, password },
      })
      expect(response.statusCode).toBe(200)
      const cookie = response.cookies.map((c) => c.name + '=' + c.value).join('; ')
      const client = config.clients[0]!
      const verifier = randomUUID() + randomUUID()
      const binding = {
        client_id: client.clientId,
        redirect_uri: client.redirectUris[0]!,
        resource: config.resource,
      }
      const auth = await app.inject({
        url:
          '/api/auth/oauth2/authorize?' +
          new URLSearchParams({
            ...binding,
            scope: client.scopes.join(' '),
            response_type: 'code',
            state: randomUUID(),
            code_challenge: createHash('sha256').update(verifier).digest('base64url'),
            code_challenge_method: 'S256',
          }),
        headers: { cookie, accept: 'application/json' },
      })
      expect(auth.statusCode).toBe(200)
      const decision = await app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/consent',
        headers: { cookie, origin },
        payload: { accept: true, oauth_query: new URL(auth.json().url).searchParams.toString() },
      })
      expect(decision.statusCode).toBe(200)
      const code = new URL(decision.json().url).searchParams.get('code')!
      const exchange = await app.inject({
        method: 'POST',
        url: '/api/auth/oauth2/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          ...binding,
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
        }).toString(),
      })
      expect(exchange.statusCode).toBe(200)
      return exchange.json().access_token as string
    }
    const rdA = randomUUID()
    const rdB = randomUUID()
    const ops = randomUUID()
    const forToken = (token: string) => async (name: string, args: object) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/admin/mcp',
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      })
      expect(response.statusCode).toBe(200)
      expect(response.headers['www-authenticate']).toBeUndefined()
      const frame = response.body.split('\n').find((line) => line.startsWith('data:'))
      const { result, error } = JSON.parse(frame ? frame.slice(5) : response.body)
      if (error) {
        return { error }
      }
      return result.isError ? result : JSON.parse(result.content[0].text)
    }
    try {
      await seedDatabase(db)
      await db
        .update(roles)
        .set({ permissions: ['user:read'], dataScope: 'DEPT_ONLY' })
        .where(eq(roles.id, roleMember))
      await insertTestUsersAsync(db, [
        { id: userMember, username: 'reader_rd', name: '部门一', departmentId: deptRd },
        { id: other, username: 'reader_ops', name: '部门二', departmentId: deptOps },
        { id: rdA, username: 'scope_rd_a', name: 'A', departmentId: deptRd },
        { id: rdB, username: 'scope_rd_b', name: 'B', departmentId: deptRd },
        { id: ops, username: 'scope_ops', name: 'C', departmentId: deptOps },
      ])
      await db.insert(userRoles).values(
        [rdA, rdB, ops].map((userId) => ({
          userId,
          roleId: roleDeptManager,
          departmentId: userId === ops ? deptOps : deptRd,
        })),
      )
      const readRole = randomUUID()
      await db.insert(roles).values({
        id: readRole,
        code: 'role_reader',
        name: '独立角色读取',
        permissions: ['role:read'],
        dataScope: 'ALL',
      })
      await db.insert(userRoles).values(
        [userMember, other].flatMap((userId) => [
          { userId, roleId: roleMember, departmentId: userId === other ? deptOps : deptRd },
          { userId, roleId: readRole },
        ]),
      )
      const hash = await hashPassword(password)
      await db.insert(accounts).values(
        [userMember, other].map((userId) => ({
          userId,
          accountId: userId,
          providerId: 'credential',
          password: hash,
        })),
      )
      const baseContext = await runtime.context()
      await runtime.runPromise(registerExternalClients(await runtime.runPromise(DbService), config))
      await app.register(authPlugin, {
        baseContext,
        auth: await runtime.runPromise(AuthService),
        publicUrl: origin,
      })
      await app.register(externalPlugin, { baseContext })
      const call = forToken(await login('reader_rd'))
      const callOther = forToken(await login('reader_ops'))
      expect(await callOther('scopeList', { page: 1 })).toEqual({ ids: [ops], total: 1 })
      expect(await call('scopeList', { page: 1 })).toEqual({ ids: [rdA], total: 2 })
      expect(await call('scopeList', { page: 2 })).toEqual({ ids: [rdB], total: 2 })
      const members = { roleId: roleDeptManager, mode: 'management', page: 1, pageSize: 1 }
      const page = (id: string, total: number) => ({
        items: [{ id, status: 'active' }],
        pagination: { page: 1, pageSize: 1, total, totalPages: total },
      })
      expect(await call('queryRoleMembers', members)).toEqual(page(rdA, 2))
      expect(await callOther('queryRoleMembers', members)).toEqual(page(ops, 1))
      expect(await call('queryRoleMembers', { ...members, mode: 'runtime' })).toEqual(page(rdA, 2))
      expect(await call('scopeOne', { id: rdA })).toEqual({ id: rdA })
      const hidden = await call('scopeOne', { id: ops })
      expect(hidden.isError).toBe(true)
      expect(hidden).toEqual(await call('scopeOne', { id: randomUUID() }))

      expect(await callOther('scopeOne', { id: rdA })).toEqual(hidden)
      const actors = await harness.pg.query(
        "SELECT DISTINCT actor_id FROM audit_logs WHERE action='external:access' AND after_snapshot->>'operation'='scopeList' AND after_snapshot->>'clientId'='scope-fixture'",
      )
      expect(actors.rows).toEqual(
        expect.arrayContaining([{ actor_id: userMember }, { actor_id: other }]),
      )
      await runtime.runPromise(setUserDepartment(userMember, deptOps))
      // 调岗不隐式迁移旧授权，显式授权新部门后才重新开放。
      expect((await call('scopeList', { page: 1 })).error).toMatchObject({ code: -32602 })
      await db
        .insert(userRoles)
        .values({ userId: userMember, roleId: roleMember, departmentId: deptOps })
      expect(await call('scopeList', { page: 1 })).toEqual({ ids: [ops], total: 1 })
      expect(await call('queryRoleMembers', members)).toEqual(page(ops, 1))
      expect(await call('scopeOne', { id: ops })).toEqual({ id: ops })
      expect(await call('scopeOne', { id: rdA })).toEqual(hidden)
    } finally {
      await app.close()
      await runtime.dispose()
      await harness.close()
    }
  },
  30000,
)
