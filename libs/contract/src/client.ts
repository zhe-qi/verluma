import { authContracts } from './domains/system/auth/index.ts'
import { dictsContracts } from './domains/system/dicts/index.ts'
import { paramsContracts } from './domains/system/params/index.ts'
import { resourcesContracts } from './domains/system/resources/index.ts'

/**
 * 前台契约聚合：从各业务域的 `client` 子契约按路由 key 组装。
 */
export const clientContract = {
  auth: authContracts.client,
  dicts: dictsContracts.client,
  params: paramsContracts.client,
  resources: resourcesContracts.client,
}

export type ClientContract = typeof clientContract
