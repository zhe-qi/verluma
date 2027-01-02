import { Effect, Layer, ManagedRuntime } from 'effect'
import { describe, expect, it } from 'vitest'

import { createAppRouters } from '#router'
import {
  AUTHENTICATED_ENTRIES,
  collectScopeLeaves,
  env,
} from '#testing/contract-consistency-fixture'
import { authLayerStub } from '#testing/stubs/index'
import { isPermission } from '@verluma/authz/actions'
import {
  ALL_PERMISSIONS,
  AuthMeOutputSchema,
  CONTRACT_SCOPE_ENTRIES,
  CreateRoleInputSchema,
  NON_OPENAPI_CONTRACT_SCOPES,
  OPENAPI_CONTRACT_SCOPES,
  RoleSchema,
  getAccessMeta,
} from '@verluma/contract'
import { HealthRegistry, WideEventSink } from '@verluma/runtime'

import { createHttpApp } from './http/app.ts'
import { AuthService } from './infra/auth.layer.ts'

describe('核心契约一致性', () => {
  it('铁律 1：全仓所有路由（各契约作用域）必须显式声明 output schema', () => {
    const allLeaves = collectScopeLeaves(CONTRACT_SCOPE_ENTRIES)
    expect(allLeaves.length).toBeGreaterThanOrEqual(40)

    for (const leaf of allLeaves) {
      const def = leaf.contract['~orpc']
      const hasOutput =
        def.outputSchema !== undefined ||
        (Array.isArray(def.outputSchemas) && def.outputSchemas.length > 0)
      expect(hasOutput, `路由 ${leaf.path} 缺少 output schema`).toBe(true)
    }
  })

  it('铁律 2：所有受保护路由必须声明 auth=authenticated 与合法权限点（ACTIONS 或 self）', () => {
    const protectedLeaves = collectScopeLeaves(AUTHENTICATED_ENTRIES)
    expect(protectedLeaves.length).toBeGreaterThanOrEqual(38)

    for (const leaf of protectedLeaves) {
      const access = getAccessMeta(leaf.contract as never)
      expect(access, `受保护路由 ${leaf.path} 缺少 accessMeta`).toBeDefined()
      expect(access?.auth, `受保护路由 ${leaf.path} 必须声明 auth=authenticated`).toBe(
        'authenticated',
      )
      const permission = access?.auth === 'authenticated' ? access.permission : ''
      const validPerm = permission === 'self' || isPermission(permission)
      expect(validPerm, `路由 ${leaf.path} 声明了未登记权限点：${permission}`).toBe(true)
    }
  })

  it('权限点 Schema 只接受已登记权限点，防止后续回归成 z.array(z.string())', () => {
    const validPermission = ALL_PERMISSIONS[0]
    if (!validPermission) {
      throw new Error('ALL_PERMISSIONS 不得为空')
    }
    const permissionArrays = [
      RoleSchema.shape.permissions,
      CreateRoleInputSchema.shape.permissions,
      AuthMeOutputSchema.shape.permissions,
    ] as const

    for (const schema of permissionArrays) {
      expect(schema.safeParse([validPermission]).success, '应接受 ALL_PERMISSIONS 合法成员').toBe(
        true,
      )
      expect(schema.safeParse(['not:a:real:permission']).success, '必须拒绝未登记权限字符串').toBe(
        false,
      )
    }
  })

  it('铁律 3：OpenAPI 3.1 规范快照（/spec.json）严禁包含任何 /admin 路由', async () => {
    const runtime = ManagedRuntime.make(Layer.empty)
    const health = await Effect.runPromise(Effect.provide(HealthRegistry, HealthRegistry.layer))
    const auth = await Effect.runPromise(Effect.provide(AuthService, authLayerStub()))
    const app = await createHttpApp({
      env,
      health,
      wideEventSink: WideEventSink.of({ emit: () => Effect.void }),
      auth,
      effectRuntime: runtime,
      routers: createAppRouters(),
    })

    try {
      const specRes = await app.inject({ method: 'GET', url: '/spec.json' })
      expect(specRes.statusCode).toBe(200)
      const spec = specRes.json() as { openapi: string; paths: Record<string, unknown> }
      expect(spec.openapi).toMatch(/^3\.1\./)

      const paths = Object.keys(spec.paths)
      expect(paths.length).toBeGreaterThan(0)

      const matchesScope = (path: string, scope: string) =>
        path === `/${scope}` || path.startsWith(`/${scope}/`)

      // 严禁包含任何未开启 OpenAPI 的作用域（当前为 admin）路径
      expect(
        paths.filter((p) => NON_OPENAPI_CONTRACT_SCOPES.some((scope) => matchesScope(p, scope))),
      ).toEqual([])
      // 必须包含全部开放作用域（client / public）路径
      for (const scope of OPENAPI_CONTRACT_SCOPES) {
        expect(
          paths.some((p) => matchesScope(p, scope)),
          `OpenAPI 快照必须包含 ${scope} 作用域路径`,
        ).toBe(true)
      }
    } finally {
      await app.close()
      await runtime.dispose()
    }
  })
})
