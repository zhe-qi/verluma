import {
  ProcedureContract,
  type AnyProcedureContract,
  type ContractRouterClient,
} from '@orpc/contract'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import {
  audited,
  collectAuditedRoutes,
  getAuditMeta,
  NON_ROUTE_AUDIT_EVENTS,
  type AuditedRouteEvent,
  type DeriveAuditedRouteEvent,
} from './core/audit.ts'
import { contractRoute, getAccessMeta, getOpenAPIMeta, scopedProcedure } from './core/meta.ts'
import {
  AssignUserRolesInputSchema,
  CreateRoleInputSchema,
  CreateUserInputSchema,
  ListLoginLogsInputSchema,
  LoginLogSchema,
  MoveDictItemInputSchema,
  PresignDownloadInputSchema,
  PresignUploadInputSchema,
  UpdateDictItemInputSchema,
  UpdateDictTypeInputSchema,
  UpdateParamInputSchema,
  UpdateRoleInputSchema,
  adminContract,
  type CreateDictItemInputSchema,
  type DictItem,
  type InvalidateAuthzCacheOutput,
  type Role,
} from './domains.gen.ts'
import { CONTRACT_SCOPE_ENTRIES } from './registry.ts'

function collectProcedures(
  router: Record<string, unknown>,
  prefix: readonly string[] = [],
): Array<{ readonly key: string; readonly procedure: AnyProcedureContract }> {
  const results: Array<{ readonly key: string; readonly procedure: AnyProcedureContract }> = []
  for (const [name, value] of Object.entries(router)) {
    const nextPath = [...prefix, name]
    if (value instanceof ProcedureContract) {
      results.push({ key: nextPath.join('.'), procedure: value })
    } else if (typeof value === 'object' && value !== null) {
      results.push(...collectProcedures(value as Record<string, unknown>, nextPath))
    }
  }
  return results
}

describe('contract routers & purity invariants', () => {
  it('字典项移动要求写权限，校验放置方向和参照项', () => {
    const input = {
      dictTypeId: '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b50',
      id: '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b51',
      targetId: '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b52',
      placement: 'before',
    }
    expect(getAccessMeta(adminContract.dicts.moveItem)).toEqual({
      auth: 'authenticated',
      scope: 'admin',
      permission: 'dict:write',
    })
    expect(MoveDictItemInputSchema.parse(input)).toEqual(input)
    expect(MoveDictItemInputSchema.safeParse({ ...input, placement: 'above' }).success).toBe(false)
    expect(MoveDictItemInputSchema.safeParse({ ...input, targetId: input.id }).success).toBe(false)
  })

  it('拒绝 contractRoute 中硬编码 /api 或 /v1 前缀', () => {
    expect(() => contractRoute({ method: 'GET', path: '/api/dicts' })).toThrow(/相对路径/)
    expect(() => contractRoute({ method: 'GET', path: '/v1/dicts' })).toThrow(/相对路径/)
    expect(() => contractRoute({ method: 'GET', path: '/api' })).toThrow(/相对路径/)
    expect(() => contractRoute({ method: 'GET', path: '/v1' })).toThrow(/相对路径/)
    expect(() => contractRoute({ method: 'GET', path: '/dicts' })).not.toThrow()
  })

  it('enforces output schema, relative path, and pure JSON Schema on every route', () => {
    for (const { scope, router } of CONTRACT_SCOPE_ENTRIES) {
      const procedures = collectProcedures(router)
      expect(procedures.length, `${scope} contract must define procedures`).toBeGreaterThan(0)

      for (const { key, procedure } of procedures) {
        const def = procedure['~orpc']

        // 1. Every route declares an explicit output schema
        expect(
          def.outputSchemas?.length,
          `${scope}.${key} must declare output schema`,
        ).toBeGreaterThan(0)

        // 2. Every route declares relative OpenAPI path without /api or /v1 prefix
        const openApiMeta = getOpenAPIMeta(procedure)
        expect(openApiMeta?.method, `${scope}.${key} must declare HTTP method`).toBeDefined()
        expect(openApiMeta?.path, `${scope}.${key} must declare relative path`).toMatch(/^\//)
        expect(openApiMeta?.path, `${scope}.${key} must not start with /api`).not.toMatch(
          /^\/api(?:\/|$)/,
        )
        expect(openApiMeta?.path, `${scope}.${key} must not start with /v1`).not.toMatch(
          /^\/v1(?:\/|$)/,
        )

        // 3. All input & output schemas are ZodType and serialize to pure JSON Schema cleanly
        for (const schema of [...(def.inputSchemas ?? []), ...(def.outputSchemas ?? [])]) {
          expect(schema, `${scope}.${key} schema must be a ZodType`).toBeInstanceOf(z.ZodType)
          const jsonSchema = z.toJSONSchema(schema as z.ZodType)
          expect(jsonSchema, `${scope}.${key} schema must emit JSON Schema`).toBeTypeOf('object')
        }
      }
    }
  })

  it('enforces authenticated scope and permission metadata on every authenticated contract', () => {
    const authenticatedEntries = CONTRACT_SCOPE_ENTRIES.filter(
      (entry) => entry.auth === 'authenticated',
    )
    expect(authenticatedEntries.length).toBeGreaterThan(0)

    for (const { scope, router } of authenticatedEntries) {
      for (const { key, procedure } of collectProcedures(router)) {
        const access = getAccessMeta(procedure)
        expect(access, `${scope}.${key} must declare access metadata`).toEqual(
          expect.objectContaining({
            auth: 'authenticated',
            scope,
            permission: expect.stringMatching(/^(?:self|[a-z0-9_-]+:[a-z0-9_-]+)$/),
          }),
        )
      }
    }
  })

  it('enforces public access metadata on every public contract', () => {
    const publicEntries = CONTRACT_SCOPE_ENTRIES.filter((entry) => entry.auth === 'public')
    expect(publicEntries.length).toBeGreaterThan(0)

    for (const { scope, router } of publicEntries) {
      for (const { key, procedure } of collectProcedures(router)) {
        const access = getAccessMeta(procedure)
        expect(access, `${scope}.${key} must declare public access metadata`).toEqual({
          auth: 'public',
          scope,
        })
      }
    }
  })

  it('scopedProcedure 产出带作用域与权限点的 authenticated 访问元数据', () => {
    const procedure = scopedProcedure('client', 'dict:read')
      .input(z.object({}))
      .output(z.object({}))

    expect(getAccessMeta(procedure)).toEqual({
      auth: 'authenticated',
      scope: 'client',
      permission: 'dict:read',
    })
  })

  it('enforces PATCH non-empty check while allowing explicit null clearing', () => {
    const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c'

    expect(UpdateDictTypeInputSchema.safeParse({ id }).success).toBe(false)
    expect(UpdateDictTypeInputSchema.parse({ id, description: null })).toEqual({
      id,
      description: null,
    })

    expect(UpdateDictItemInputSchema.safeParse({ id }).success).toBe(false)
    expect(UpdateDictItemInputSchema.parse({ id, extra: null })).toEqual({
      id,
      extra: null,
    })

    expect(UpdateParamInputSchema.safeParse({ id }).success).toBe(false)
    expect(UpdateParamInputSchema.parse({ id, description: null })).toEqual({
      id,
      description: null,
    })
  })

  it('validates S3 dual-presigned resource upload and download contracts', () => {
    const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c'

    expect(
      PresignUploadInputSchema.parse({
        originalName: 'invoice.pdf',
        mimeType: '  APPLICATION/PDF ',
        sizeBytes: 1024,
      }),
    ).toEqual({
      originalName: 'invoice.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 1024,
      visibility: 'private',
      checksumSha256: undefined,
    })

    expect(
      PresignUploadInputSchema.safeParse({
        originalName: 'bad.bin',
        mimeType: 'not-a-mime',
        sizeBytes: 10,
      }).success,
    ).toBe(false)

    expect(PresignDownloadInputSchema.parse({ id })).toEqual({
      id,
      disposition: 'attachment',
    })
  })
})

describe('管理端契约审计', () => {
  it('管理端审计路由和非路由事件保留历史键与资源归属', () => {
    const expected = [
      { route: 'auth.changePassword', resourceType: 'user', action: 'auth:change-password' },
      { route: 'auth.updateProfile', resourceType: 'user', action: 'auth:update-profile' },
      { route: 'departments.create', resourceType: 'department', action: 'department:create' },
      { route: 'departments.remove', resourceType: 'department', action: 'department:delete' },
      { route: 'departments.update', resourceType: 'department', action: 'department:update' },
      { route: 'dicts.create', resourceType: 'dict_type', action: 'dict:create' },
      { route: 'dicts.createItem', resourceType: 'dict_item', action: 'dict:item-create' },
      { route: 'dicts.moveItem', resourceType: 'dict_item', action: 'dict:item-move' },
      { route: 'dicts.remove', resourceType: 'dict_type', action: 'dict:delete' },
      { route: 'dicts.removeItem', resourceType: 'dict_item', action: 'dict:item-delete' },
      { route: 'dicts.update', resourceType: 'dict_type', action: 'dict:update' },
      { route: 'dicts.updateItem', resourceType: 'dict_item', action: 'dict:item-update' },
      // #region template:import-export
      { route: 'exports.create', resourceType: 'export_job', action: 'export:create' },
      { route: 'imports.create', resourceType: 'import_job', action: 'import:create' },
      // #endregion template:import-export
      { route: 'notices.create', resourceType: 'notice', action: 'notice:create' },
      { route: 'notices.publish', resourceType: 'notice', action: 'notice:publish' },
      { route: 'notices.remove', resourceType: 'notice', action: 'notice:delete' },
      { route: 'notices.revoke', resourceType: 'notice', action: 'notice:revoke' },
      { route: 'notices.update', resourceType: 'notice', action: 'notice:update' },
      {
        route: 'ops.invalidateAuthzCache',
        resourceType: 'ops_cache',
        action: 'ops:cache_invalidate',
      },
      { route: 'ops.purgeCacheByPrefix', resourceType: 'ops_cache', action: 'ops:cache_purge' },
      {
        route: 'ops.reconcileWebhooks',
        resourceType: 'webhook_event',
        action: 'ops:webhook_reconcile',
      },
      {
        route: 'ops.replayWebhookEvent',
        resourceType: 'webhook_event',
        action: 'ops:webhook_replay',
      },
      { route: 'params.create', resourceType: 'param', action: 'param:create' },
      { route: 'params.remove', resourceType: 'param', action: 'param:delete' },
      { route: 'params.update', resourceType: 'param', action: 'param:update' },
      { route: 'resources.remove', resourceType: 'resource', action: 'resource:delete' },
      { route: 'roles.assignMembers', resourceType: 'role', action: 'role:assign-members' },
      { route: 'roles.create', resourceType: 'role', action: 'role:create' },
      { route: 'roles.remove', resourceType: 'role', action: 'role:delete' },
      { route: 'roles.removeMembers', resourceType: 'role', action: 'role:remove-members' },
      { route: 'roles.update', resourceType: 'role', action: 'role:update' },
      { route: 'sessions.revoke', resourceType: 'session', action: 'session:revoke' },
      { route: 'users.assignRoles', resourceType: 'user', action: 'user:assign-roles' },
      { route: 'users.batchRemove', resourceType: 'user', action: 'user:batch-delete' },
      { route: 'users.batchStatus', resourceType: 'user', action: 'user:batch-status' },
      { route: 'users.create', resourceType: 'user', action: 'user:create' },
      { route: 'users.remove', resourceType: 'user', action: 'user:delete' },
      { route: 'users.resetPassword', resourceType: 'user', action: 'user:reset-password' },
      { route: 'users.update', resourceType: 'user', action: 'user:update' },
      {
        route: 'watermarks.reportTamper',
        resourceType: 'watermark_record',
        action: 'watermark:tamper-report',
      },
    ] as const
    const nonRoute = [
      { resourceType: 'audit_log', action: 'audit:cleanup' },
      { resourceType: 'export_job', action: 'export:complete' },
      { resourceType: 'passkey', action: 'passkey:delete' },
      { resourceType: 'passkey', action: 'passkey:register' },
      { resourceType: 'passkey', action: 'passkey:update' },
    ] as const
    expectTypeOf<AuditedRouteEvent>().toEqualTypeOf<(typeof expected)[number]>()
    expectTypeOf<(typeof NON_ROUTE_AUDIT_EVENTS)[number]>().toEqualTypeOf<
      (typeof nonRoute)[number]
    >()
    const routes = collectAuditedRoutes(adminContract).sort((a, b) =>
      a.route.localeCompare(b.route),
    )
    expect(
      routes.map(({ route, resourceType, action }) => ({ route, resourceType, action })),
    ).toEqual(expected)
    for (const { method } of routes) {
      expect(method).toBeDefined()
      expect(method).not.toBe('GET')
    }
    expect(
      NON_ROUTE_AUDIT_EVENTS.toSorted(
        (a, b) => a.resourceType.localeCompare(b.resourceType) || a.action.localeCompare(b.action),
      ),
    ).toEqual(nonRoute)
    for (const procedure of [
      adminContract.roles.list,
      adminContract.dicts.list,
      adminContract.auth.me,
    ]) {
      expect(getAuditMeta(procedure)).toBeUndefined()
    }
  })

  it('标记派生新实例，保留契约并在类型层封闭构造链', () => {
    const original = scopedProcedure('admin', 'role:write').input(z.string()).output(z.boolean())
    const marked = audited(original)
    expect(marked).not.toBe(original)
    expect(getAuditMeta(original)).toBeUndefined()
    expect(getAuditMeta(marked)).toEqual({})
    expectTypeOf<Extract<keyof typeof marked, 'meta' | 'errors' | 'input' | 'output'>>().toBeNever()

    type Client = ContractRouterClient<typeof adminContract>
    expectTypeOf<Client['roles']['create']>()
      .parameter(0)
      .toEqualTypeOf<z.input<typeof CreateRoleInputSchema>>()
    expectTypeOf<Client['roles']['create']>().returns.resolves.toEqualTypeOf<Role>()
    expectTypeOf<Client['dicts']['createItem']>()
      .parameter(0)
      .toEqualTypeOf<z.input<typeof CreateDictItemInputSchema>>()
    expectTypeOf<Client['dicts']['createItem']>().returns.resolves.toEqualTypeOf<DictItem>()
    expectTypeOf<Client['ops']['invalidateAuthzCache']>()
      .parameter(0)
      .toEqualTypeOf<void | undefined>()
    expectTypeOf<
      Client['ops']['invalidateAuthzCache']
    >().returns.resolves.toEqualTypeOf<InvalidateAuthzCacheOutput>()
  })

  it('拒绝宽 string、空串、联合选项，冻结选项防变异并统一分词边界', () => {
    const base = scopedProcedure('admin', 'role:write')
      .meta(contractRoute({ method: 'POST', path: '/roles/test' }))
      .input(z.object({}))
      .output(z.object({}))

    // 1. 选项浅拷贝并冻结：修改原对象不得污染已标记路由的元数据
    const mutableOpts = { resource: 'role', action: 'role:historic' } as {
      resource: 'role'
      action: 'role:historic'
    }
    const frozenMarked = audited(base, mutableOpts)
    ;(mutableOpts as { action: string }).action = 'role:mutated'
    expect(getAuditMeta(frozenMarked)).toEqual({ resource: 'role', action: 'role:historic' })
    expect(Object.isFrozen(getAuditMeta(frozenMarked))).toBe(true)

    // 2. 运行时拒绝空串、纯空白、带首尾空白及超长覆盖键
    expect(() => audited(base, { action: '' } as never)).toThrow(/审计选项/)
    expect(() => audited(base, { resource: '   ' } as never)).toThrow(/审计选项/)
    expect(() => audited(base, { action: ' role:create ' } as never)).toThrow(/审计选项/)
    expect(() => audited(base, { action: 'a'.repeat(101) } as never)).toThrow(/审计选项/)

    // 3. 编译期拒绝宽 string、空串与联合选项，同时允许显式 undefined 回退默认
    const wideOpts = { action: 'role:historic' }
    const unionOpts = {} as { readonly resource: 'user' } | { readonly action: 'role:historic' }
    const rejectedCalls = [
      // @ts-expect-error 宽 string 不得放宽整个资源的动作联合
      () => audited(base, wideOpts),
      // @ts-expect-error 空字符串覆盖键不得通过类型检查
      () => audited(base, { action: '' }),
      // @ts-expect-error 联合选项会导致静态与运行时分支漂移
      () => audited(base, unionOpts),
    ]
    expect(rejectedCalls).toHaveLength(3)

    const fallbackProc = audited(base, { resource: undefined })
    type FallbackEvent = DeriveAuditedRouteEvent<'roles', 'create', typeof fallbackProc>
    expectTypeOf<FallbackEvent>().toEqualTypeOf<{
      readonly route: 'roles.create'
      readonly resourceType: 'role'
      readonly action: 'role:create'
    }>()

    // 4. 下划线与连续大写+数字边界在类型层与运行时保持一致
    const syncProc = audited(base)
    const xmlProc = audited(base)
    type SyncEvent = DeriveAuditedRouteEvent<'roles', 'sync_Version', typeof syncProc>
    type XmlEvent = DeriveAuditedRouteEvent<'dicts', 'fetchXML2ValueItem', typeof xmlProc>
    expectTypeOf<SyncEvent>().toEqualTypeOf<{
      readonly route: 'roles.sync_Version'
      readonly resourceType: 'role'
      readonly action: 'role:sync-version'
    }>()
    expectTypeOf<XmlEvent>().toEqualTypeOf<{
      readonly route: 'dicts.fetchXML2ValueItem'
      readonly resourceType: 'dict'
      readonly action: 'dict:item-fetch-xml2-value'
    }>()
    expect(
      collectAuditedRoutes({
        roles: { sync_Version: syncProc },
        dicts: { fetchXML2ValueItem: xmlProc },
      }).map(({ route, resourceType, action }) => ({ route, resourceType, action })),
    ).toEqual([
      { route: 'roles.sync_Version', resourceType: 'role', action: 'role:sync-version' },
      {
        route: 'dicts.fetchXML2ValueItem',
        resourceType: 'dict',
        action: 'dict:item-fetch-xml2-value',
      },
    ])
  })
})

describe('输入边界与时间区间校验', () => {
  const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5c'
  const otherId = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b5d'
  const email254 = `${'a'.repeat(242)}@example.com`

  it('LoginLogSchema 接受 254 位账号快照与 128 位 IP，超出上限拒绝', () => {
    const base = {
      id,
      userId: null,
      username: email254,
      userName: null,
      departmentId: null,
      eventType: 'login_success' as const,
      status: 'success' as const,
      failureReason: null,
      ipAddress: '1'.repeat(128),
      userAgent: null,
      traceId: 'trace-1',
      createdAt: '2026-11-25T06:30:00.000Z',
    }

    expect(LoginLogSchema.safeParse(base).success).toBe(true)
    expect(LoginLogSchema.safeParse({ ...base, username: `${email254}a` }).success).toBe(false)
    expect(LoginLogSchema.safeParse({ ...base, ipAddress: '1'.repeat(129) }).success).toBe(false)
  })

  it('ListLoginLogsInputSchema 拒绝 startAt >= endAt，仅接受严格左闭右开区间', () => {
    expect(
      ListLoginLogsInputSchema.safeParse({
        startAt: '2026-11-25T06:30:00.123456Z',
        endAt: '2026-11-25T14:30:00.123457+08:00',
      }).success,
    ).toBe(true)
    expect(
      ListLoginLogsInputSchema.safeParse({
        startAt: '2026-11-25T06:30:00.000Z',
        endAt: '2026-11-25T06:30:00.000Z',
      }).success,
    ).toBe(false)
    expect(
      ListLoginLogsInputSchema.safeParse({
        startAt: '2026-11-26T06:30:00.000Z',
        endAt: '2026-11-25T06:30:00.000Z',
      }).success,
    ).toBe(false)
    expect(
      ListLoginLogsInputSchema.safeParse({
        startAt: '2026-11-25T06:30:00.000Z',
        endAt: '2026-11-26T06:30:00.000Z',
      }).success,
    ).toBe(true)
  })

  it('角色自定义部门与权限数组严格执行数量上限', () => {
    const departmentIds = Array.from({ length: 201 }, () => id)
    expect(
      CreateRoleInputSchema.safeParse({
        code: 'role_custom',
        name: '自定义角色',
        customDepartmentIds: departmentIds,
      }).success,
    ).toBe(false)
    expect(
      CreateRoleInputSchema.safeParse({
        code: 'role_custom',
        name: '自定义角色',
        customDepartmentIds: departmentIds.slice(0, 200),
      }).success,
    ).toBe(true)
    expect(
      CreateRoleInputSchema.safeParse({
        code: 'role_custom',
        name: '自定义角色',
        permissions: Array.from({ length: 101 }, () => 'user:read'),
      }).success,
    ).toBe(false)
    expect(
      CreateRoleInputSchema.safeParse({
        code: 'role_custom',
        name: '自定义角色',
        permissions: Array.from({ length: 100 }, () => 'user:read'),
      }).success,
    ).toBe(true)
    expect(
      UpdateRoleInputSchema.safeParse({ id, customDepartmentIds: departmentIds }).success,
    ).toBe(false)
    expect(
      UpdateRoleInputSchema.safeParse({ id, customDepartmentIds: departmentIds.slice(0, 200) })
        .success,
    ).toBe(true)
  })

  it('用户创建与角色分配的角色 ID 数组上限为 100', () => {
    const roleIds = Array.from({ length: 101 }, () => otherId)

    expect(
      CreateUserInputSchema.safeParse({
        name: '测试用户',
        email: 'tester@verluma.dev',
        username: 'tester',
        password: 'VerlumaTest!2026',
        roleIds,
      }).success,
    ).toBe(false)
    expect(
      CreateUserInputSchema.safeParse({
        name: '测试用户',
        email: 'tester@verluma.dev',
        username: 'tester',
        password: 'VerlumaTest!2026',
        roleIds: roleIds.slice(0, 100),
      }).success,
    ).toBe(true)
    expect(AssignUserRolesInputSchema.safeParse({ id, roleIds }).success).toBe(false)
    expect(
      AssignUserRolesInputSchema.safeParse({ id, roleIds: roleIds.slice(0, 100) }).success,
    ).toBe(true)
  })
})
