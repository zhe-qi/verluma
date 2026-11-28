/**
 * 契约作用域声明的单一真理源（纯元数据层）。
 *
 * 本文件严禁导入 `admin.ts` / `client.ts` / `public.ts`，避免与聚合注册表形成循环依赖：
 * 各端契约、HTTP 插件、门禁脚本与文档生成器统一从这里读取作用域能力，增删 Scope 只需改一处。
 */

/** 契约作用域的认证类别 */
export type ContractAuthKind = 'public' | 'authenticated'

/** `/api/rpc/*` RPC 通道的认证模式 */
export type ContractRpcAuthMode = 'cookie' | 'bearer' | 'public'

/** `/api/v1/*` OpenAPI REST 通道的认证模式 */
export type ContractOpenApiAuthMode = 'bearer' | 'public'

/** 单个契约作用域的能力声明 */
export interface ContractScopeConfig {
  readonly label: string
  readonly auth: ContractAuthKind
  readonly rpcAuthMode: ContractRpcAuthMode
  readonly openApi: boolean
  readonly openApiAuthMode?: ContractOpenApiAuthMode
  readonly mcp: boolean
}

/** 全部契约作用域的声明式配置 */
export const SCOPE_DEFINITIONS = {
  admin: {
    label: '管理端',
    auth: 'authenticated',
    rpcAuthMode: 'cookie',
    openApi: false,
    mcp: false,
  },
  client: {
    label: '前台',
    auth: 'authenticated',
    rpcAuthMode: 'cookie',
    openApi: true,
    openApiAuthMode: 'bearer',
    mcp: false,
  },
  public: {
    label: '公开',
    auth: 'public',
    rpcAuthMode: 'public',
    openApi: true,
    openApiAuthMode: 'public',
    mcp: true,
  },
} as const satisfies Record<string, ContractScopeConfig>

/** 全部契约作用域名称 */
export type ContractScope = keyof typeof SCOPE_DEFINITIONS

/** 仅需要登录认证的作用域 */
export type AuthenticatedContractScope = {
  [K in ContractScope]: (typeof SCOPE_DEFINITIONS)[K]['auth'] extends 'authenticated' ? K : never
}[ContractScope]

/** 仅公开访问的作用域 */
export type PublicContractScope = {
  [K in ContractScope]: (typeof SCOPE_DEFINITIONS)[K]['auth'] extends 'public' ? K : never
}[ContractScope]

/** 仅通过 OpenAPI 暴露的作用域 */
export type OpenApiContractScope = {
  [K in ContractScope]: (typeof SCOPE_DEFINITIONS)[K]['openApi'] extends true ? K : never
}[ContractScope]

/** 全部契约作用域名称元组（顺序即注册顺序） */
export const CONTRACT_SCOPES = Object.keys(SCOPE_DEFINITIONS) as [ContractScope, ...ContractScope[]]

/** 开启 OpenAPI 暴露的作用域 */
export const OPENAPI_CONTRACT_SCOPES = CONTRACT_SCOPES.filter(
  (scope): scope is OpenApiContractScope => SCOPE_DEFINITIONS[scope].openApi,
)

/** 未开启 OpenAPI 暴露（仅 RPC）的作用域 */
export const NON_OPENAPI_CONTRACT_SCOPES = CONTRACT_SCOPES.filter(
  (scope) => !SCOPE_DEFINITIONS[scope].openApi,
)

/** 暴露为 MCP 工具的作用域 */
export const MCP_CONTRACT_SCOPES = CONTRACT_SCOPES.filter((scope) => SCOPE_DEFINITIONS[scope].mcp)

/** 运行时收窄：判断任意字符串是否为已声明契约作用域 */
export function isContractScope(value: string): value is ContractScope {
  return Object.hasOwn(SCOPE_DEFINITIONS, value)
}
