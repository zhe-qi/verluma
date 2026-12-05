/**
 * 契约聚合注册表：集中收录各端契约，供契约一致性测试和 Cedar 权限校验使用。
 *
 * 新增或删除 Scope 时只需在 `scopes.ts` 声明配置，再执行 `pnpm gen` 自动更新 `domains.gen.ts` 与 `CONTRACT_ROUTERS`。
 */
import { CONTRACT_ROUTERS } from './domains.gen.ts'
import { CONTRACT_SCOPES, SCOPE_DEFINITIONS } from './scopes.ts'

export { CONTRACT_ROUTERS }

/** 带完整元数据与 router 的作用域条目，按 `CONTRACT_SCOPES` 顺序展开 */
export const CONTRACT_SCOPE_ENTRIES = CONTRACT_SCOPES.map((scope) => ({
  scope,
  ...SCOPE_DEFINITIONS[scope],
  router: CONTRACT_ROUTERS[scope],
}))
