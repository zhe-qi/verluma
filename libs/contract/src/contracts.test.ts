import { ProcedureContract, type AnyProcedureContract } from '@orpc/contract'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { contractRoute, getAccessMeta, getOpenAPIMeta, scopedProcedure } from './core/meta.ts'
import { LoginLogSchema, ListLoginLogsInputSchema } from './domains/system/audit-logs/schema.ts'
import {
  UpdateDictItemInputSchema,
  UpdateDictTypeInputSchema,
} from './domains/system/dicts/schema.ts'
import { UpdateParamInputSchema } from './domains/system/params/schema.ts'
import {
  PresignDownloadInputSchema,
  PresignUploadInputSchema,
} from './domains/system/resources/schema.ts'
import { CreateRoleInputSchema, UpdateRoleInputSchema } from './domains/system/roles/schema.ts'
import { AssignUserRolesInputSchema, CreateUserInputSchema } from './domains/system/users/schema.ts'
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
