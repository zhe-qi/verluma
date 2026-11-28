import { getOpenAPIMeta, openapi, OpenAPIGenerator } from '@orpc/openapi'
import { os, type AnyRouter } from '@orpc/server'
import { ZodToJsonSchemaConverter } from '@orpc/zod'

import { type AppEnv } from '#infra/env'
import { ORPC_ERROR_STATUS_MAP } from '#shared/orpc'
import {
  OPENAPI_CONTRACT_SCOPES,
  SCOPE_DEFINITIONS,
  type ContractScope,
  type OpenApiContractScope,
} from '@verluma/contract'

/**
 * 按 `OPENAPI_CONTRACT_SCOPES` 动态把每个开放作用域挂到 `/<scope>` 前缀：
 * 契约层保持相对路径（如 `/params`、`/dicts/{code}`），不得硬编码 `/api` 或 `/v1`。
 * 红线：只有 `SCOPE_DEFINITIONS[scope].openApi === true` 的作用域会导出（当前不含 admin）。
 */
export function createOpenApiRouter(
  routers: Record<ContractScope, AnyRouter>,
): Record<string, AnyRouter> {
  return Object.fromEntries(
    OPENAPI_CONTRACT_SCOPES.map(
      (scope) => [scope, os.meta(openapi.prefix(`/${scope}`)).router(routers[scope])] as const,
    ),
  )
}

/**
 * 单作用域 OpenAPI 路由：为 `/spec/<scope>.json` 提供只含该 scope 的独立文档。
 */
export function createSingleScopeOpenApiRouter(
  scope: OpenApiContractScope,
  router: AnyRouter,
): Record<string, AnyRouter> {
  return { [scope]: os.meta(openapi.prefix(`/${scope}`)).router(router) }
}

/**
 * 生成 OpenAPI 3.1 规范快照（中文标题与描述），供 Scalar 文档与 `/spec*.json` 共用。
 * 默认描述动态列出全部开放作用域，`overrides` 可覆盖标题与描述。
 */
export function generateOpenApiSpec(
  router: AnyRouter,
  env: AppEnv,
  overrides?: { readonly title?: string; readonly description?: string },
) {
  const generator = new OpenAPIGenerator({
    converters: [new ZodToJsonSchemaConverter()],
  })
  const openScopes = OPENAPI_CONTRACT_SCOPES.map(
    (scope) => `${SCOPE_DEFINITIONS[scope].label}（${scope}）`,
  ).join('、')

  return generator.generate(router, {
    version: '3.1.0',
    errorStatusMap: ORPC_ERROR_STATUS_MAP,
    base: {
      info: {
        title: overrides?.title ?? 'Verluma 开放 API（v1）',
        version: '1.0.0',
        description:
          overrides?.description ??
          `面向前台应用、小程序与第三方集成的 OpenAPI 3.1 接口规范（仅包含 ${openScopes} 域，采用 Bearer / 公开认证，不含管理后台接口）。`,
      },
      servers: [{ url: `${env.APP_PUBLIC_URL.replace(/\/$/, '')}/api/v1` }],
    },
  })
}

export { getOpenAPIMeta }
