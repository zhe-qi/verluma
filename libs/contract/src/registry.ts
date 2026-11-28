/**
 * 契约聚合注册表：集中收录各端契约，供契约一致性测试和 Cedar 权限校验使用。
 *
 * 新增或删除 Scope 时只需在 `scopes.ts` 声明配置、在此处挂载 router，
 * 校验会从注册表读取已声明的作用域和契约。
 */
import { adminContract } from './admin.ts'
import { clientContract } from './client.ts'
import { publicContract } from './public.ts'
import { CONTRACT_SCOPES, SCOPE_DEFINITIONS, type ContractScope } from './scopes.ts'

/** 各契约作用域对应的聚合 router */
export const CONTRACT_ROUTERS = {
  admin: adminContract,
  client: clientContract,
  public: publicContract,
} as const satisfies Record<ContractScope, Record<string, unknown>>

/** 带完整元数据与 router 的作用域条目，按 `CONTRACT_SCOPES` 顺序展开 */
export const CONTRACT_SCOPE_ENTRIES = CONTRACT_SCOPES.map((scope) => ({
  scope,
  ...SCOPE_DEFINITIONS[scope],
  router: CONTRACT_ROUTERS[scope],
}))
