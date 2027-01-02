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
  type DeriveAuditedRouteEvent,
} from './core/audit.ts'
import { contractRoute, getAccessMeta, getOpenAPIMeta, scopedProcedure } from './core/meta.ts'
import {
  AdminUserSchema,
  AssignUserRolesInputSchema,
  AuthUserSchema,
  CreateRoleInputSchema,
  CreateUserInputSchema,
  ListLoginLogsInputSchema,
  ListUsersInputSchema,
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
  it('用户列表保留可选的角色 UUID 筛选', () => {
    const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b50'
    expect(ListUsersInputSchema.parse({ roleId: id }).roleId).toBe(id)
    expect(ListUsersInputSchema.parse({}).roleId).toBeUndefined()
    expect(ListUsersInputSchema.safeParse({ roleId: 'admin' }).success).toBe(false)
  })

  it('认证与管理端用户契约均要求提供用户名', () => {
    for (const schema of [AuthUserSchema.shape.username, AdminUserSchema.shape.username]) {
      expect(schema.safeParse('member').success).toBe(true)
      expect(schema.safeParse(null).success).toBe(false)
      expect(schema.safeParse(undefined).success).toBe(false)
    }
  })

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
    const move = { dictTypeId: input.dictTypeId, id: input.id, position: 51 }
    expect(MoveDictItemInputSchema.parse(move)).toEqual(move)
    expect(MoveDictItemInputSchema.safeParse({ ...input, position: 1 }).success).toBe(false)
    for (const position of [0, -1, 1.5]) {
      expect(MoveDictItemInputSchema.safeParse({ ...move, position }).success).toBe(false)
    }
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
            permission: expect.stringMatching(/^(?:self|[a-z0-9_-]+(?::[a-z0-9_-]+)+)$/),
          }),
        )
      }
    }
  })

  it('身份刷新和账号设置例外由契约显式声明', () => {
    for (const { router } of CONTRACT_SCOPE_ENTRIES) {
      for (const { key, procedure } of collectProcedures(router)) {
        const access = getAccessMeta(procedure)
        if (access?.auth !== 'authenticated') {
          continue
        }
        expect(access.allowDuringAccountSetup === true).toBe(
          key === 'auth.me' || key === 'auth.changePassword',
        )
        expect(access.freshIdentity === true).toBe(
          key === 'auth.me' ||
            key === 'auth.verifyStepUp' ||
            key.startsWith('ai.') ||
            key.startsWith('contextEngine.'),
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

    const expectedUpdatedAt = '2026-12-20T00:00:00Z'
    expect(UpdateParamInputSchema.safeParse({ id, expectedUpdatedAt }).success).toBe(false)
    expect(UpdateParamInputSchema.safeParse({ id, description: null }).success).toBe(false)
    expect(UpdateParamInputSchema.parse({ id, expectedUpdatedAt, description: null })).toEqual({
      id,
      expectedUpdatedAt,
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
  it('审计路由均声明非 GET 方法，普通查询不标记审计', () => {
    const routes = collectAuditedRoutes(adminContract)
    for (const { method } of routes) {
      expect(method).toBeDefined()
      expect(method).not.toBe('GET')
    }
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

  it('角色覆盖只接受唯一且已授予的权限点，省略与清空范围语义不同', () => {
    const create = { code: 'reader', name: '用户查询', permissions: ['user:read'] }
    const read = { permission: 'user:read', dataScope: 'ALL', customDepartmentIds: [] }
    const custom = { ...read, dataScope: 'CUSTOM', customDepartmentIds: [otherId] }
    expect(CreateRoleInputSchema.parse(create)).not.toHaveProperty('scopeOverrides')
    expect(UpdateRoleInputSchema.parse({ id, permissions: [] })).not.toHaveProperty(
      'scopeOverrides',
    )
    for (const scopeOverrides of [[], [read], [custom]]) {
      expect(CreateRoleInputSchema.parse({ ...create, scopeOverrides }).scopeOverrides).toEqual(
        scopeOverrides,
      )
      expect(UpdateRoleInputSchema.parse({ id, scopeOverrides })).toEqual({ id, scopeOverrides })
    }
    for (const scopeOverrides of [
      [read, custom],
      [{ ...read, permission: 'user:write' }],
      [{ ...read, dataScope: 'NONE' }],
      [{ ...read, customDepartmentIds: [id] }],
      [{ ...custom, customDepartmentIds: [] }],
      [{ ...custom, customDepartmentIds: [id, id.toUpperCase()] }],
      [{ ...custom, customDepartmentIds: Array.from({ length: 201 }, () => crypto.randomUUID()) }],
    ]) {
      expect(CreateRoleInputSchema.safeParse({ ...create, scopeOverrides }).success).toBe(false)
      expect(
        UpdateRoleInputSchema.safeParse({ id, permissions: create.permissions, scopeOverrides })
          .success,
      ).toBe(false)
    }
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
    const valid = (addRoleIds: string[], removeRoleIds: string[]) =>
      AssignUserRolesInputSchema.safeParse({ id, addRoleIds, removeRoleIds }).success
    expect(valid([], [])).toBe(false)
    expect(valid([otherId], [otherId])).toBe(false)
    expect(valid(roleIds, [])).toBe(false)
    expect(valid([], roleIds)).toBe(false)
    expect(valid([otherId], [id])).toBe(true)
    expect(valid(roleIds.slice(0, 100), [])).toBe(true)
  })
})
