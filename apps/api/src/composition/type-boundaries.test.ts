import type { InferEffectServices } from '@orpc/effect'
import type { InferRouterFinalContexts, RouterClient } from '@orpc/server'
import type { Effect } from 'effect'
import { expect, expectTypeOf, it } from 'vitest'

import type { getUserById } from '#features/users/service'
import type { AuthzService } from '#infra/authz.layer'
import type { createAppRouters } from '#router'
import type { AppRouterServices } from '#shared/module-manifest'
import type { CurrentActor } from '#shared/request-context'
import type { AppRouterContext } from '#shared/router-context'
import { moduleAvailable } from '#testing/module-availability'
import type { DbService } from '@verluma/api/db'
import type { handlerGen } from '@verluma/api/orpc'
import * as contract from '@verluma/contract'

type Routers = ReturnType<typeof createAppRouters>
type Contracts = typeof contract.CONTRACT_ROUTERS

it('用户详情处理器只有在认证中间件注入主体后才能调用服务', () => {
  type Read = ReturnType<typeof getUserById>
  type Context = InferRouterFinalContexts<Routers['admin']['users']['getById']>
  type Handler = () => Generator<Read, contract.AdminUser, never>

  expectTypeOf<InferEffectServices<Context>>().toEqualTypeOf<AppRouterServices | CurrentActor>()
  expectTypeOf<Effect.Services<Read>>().toEqualTypeOf<DbService | AuthzService | CurrentActor>()
  expectTypeOf<Effect.Success<Read>>().toEqualTypeOf<contract.AdminUser>()
  expectTypeOf<Handler>().toExtend<
    Parameters<typeof handlerGen<Context, unknown, contract.AdminUser>>[0]
  >()
  expectTypeOf<Handler>().not.toExtend<
    Parameters<typeof handlerGen<AppRouterContext, unknown, contract.AdminUser>>[0]
  >()
})

it('分配角色的客户端要求完整增删列表，写入成功也可能只收到 ID', () => {
  type Assign = RouterClient<Routers['admin']>['users']['assignRoles']
  type Input = Parameters<Assign>[0]
  type Output = Awaited<ReturnType<Assign>>

  expectTypeOf<Input>().toEqualTypeOf<{
    id: string
    departmentId?: string | undefined
    addRoleIds: string[]
    removeRoleIds: string[]
  }>()
  expectTypeOf<Omit<Input, 'removeRoleIds'>>().not.toExtend<Input>()
  expectTypeOf<Output>().toEqualTypeOf<contract.AdminUser | { id: string }>()
  expectTypeOf<{ id: number }>().not.toExtend<Output>()
  expectTypeOf<Output>().not.toExtend<contract.AdminUser>()
})

it('管理端过程接受已登记权限和 self，拒绝拼错的动作和任意字符串', () => {
  type Action = Parameters<typeof contract.adminProcedure>[0]
  expectTypeOf<Action>().toEqualTypeOf<contract.Permission | 'self'>()
  expectTypeOf<'user:write'>().toExtend<contract.Permission>()
  expectTypeOf<'self'>().not.toExtend<contract.Permission>()
  expectTypeOf<'user:wrtie'>().not.toExtend<Action>()
  expectTypeOf<string>().not.toExtend<Action>()
})

it('生成路由与各作用域契约一致，用户管理只在管理端可用', () => {
  type Domains<T> = { readonly [Scope in keyof T]: keyof T[Scope] }

  expectTypeOf<keyof Routers>().toEqualTypeOf<contract.ContractScope>()
  expectTypeOf<keyof Contracts>().toEqualTypeOf<contract.ContractScope>()
  expectTypeOf<Domains<Routers>>().toEqualTypeOf<Domains<Contracts>>()
  expectTypeOf<'users'>().toExtend<keyof Contracts['admin']>()
  expectTypeOf<'users'>().not.toExtend<keyof Routers['client'] | keyof Routers['public']>()
  expectTypeOf<string>().not.toExtend<keyof Routers['admin']>()
})

it('审批模块裁剪后，管理端契约、路由和权限同步移除', () => {
  type Installed = 'ApprovalGraphSchema' extends keyof typeof contract ? true : false
  expectTypeOf<Extract<'approvals', keyof Contracts['admin']>>().toEqualTypeOf<
    Installed extends true ? 'approvals' : never
  >()
  expectTypeOf<Extract<'approval:vote', contract.Permission>>().toEqualTypeOf<
    Installed extends true ? 'approval:vote' : never
  >()

  const installed = moduleAvailable('approvals')
  expect(Object.hasOwn(contract.CONTRACT_ROUTERS.admin, 'approvals')).toBe(installed)
  expect(contract.isPermission('approval:vote')).toBe(installed)
})
