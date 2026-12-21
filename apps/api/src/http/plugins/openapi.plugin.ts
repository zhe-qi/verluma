import { SmartCoercionHandlerPlugin } from '@orpc/json-schema'
import { OpenAPIHandler } from '@orpc/openapi/fastify'
import { type AnyRouter } from '@orpc/server'
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins'
import { ZodToJsonSchemaConverter } from '@orpc/zod'
import { type Context } from 'effect'
import { type FastifyInstance, type FastifyRequest } from 'fastify'

import { type AuthServiceShape } from '#infra/auth.layer'
import { type AppEnv } from '#infra/env'
import {
  ORPC_ERROR_STATUS_MAP,
  createAccessMetaInterceptor,
  encodeOpenApiErrorBody,
  type OrpcHandlerContext,
} from '#shared/orpc'
import { SCOPE_DEFINITIONS, isContractScope, type ContractScope } from '@verluma/contract'
import { formatErrorMessage } from '@verluma/contract/errors'
import { type EffectRuntimeLike, type WideEventCollector } from '@verluma/runtime'

import {
  createOrpcRequestContextFromBase,
  registerRawBodyParser,
  type AuthMode,
} from '../context.ts'
import { devInputInterceptors } from '../dev-detail.ts'
import { createOpenApiRouter } from '../openapi.ts'
import { getReplyTraceId, sendHttpError } from '../utils.ts'

export interface OpenApiPluginOptions {
  readonly env: AppEnv
  readonly auth: AuthServiceShape
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly routers: Record<ContractScope, AnyRouter>
  readonly getWideEvent?: (request: FastifyRequest) => WideEventCollector | undefined
  readonly maxBodySize: number
}

/**
 * 作用域 3b（`/api/v1/{client,public}/*`）：oRPC OpenAPI 3.1 REST 通道。
 * - 鉴权前显式剥离 Cookie，严格只认 Bearer（浏览器自动带 Cookie 无法穿透）；
 * - 显式拦死 `/api/v1/admin/*`，管理端接口永不经 OpenAPI 暴露；
 * - 错误响应经 `errorResponseBodyEncoder` 扁平化为 `{ code, message, params?, traceId?, issues? }`。
 */
export async function openApiPlugin(
  app: FastifyInstance,
  options: OpenApiPluginOptions,
): Promise<void> {
  registerRawBodyParser(app)

  const openApiRouter = createOpenApiRouter(options.routers)

  const handler = new OpenAPIHandler<OrpcHandlerContext<never>>(openApiRouter, {
    errorStatuses: ORPC_ERROR_STATUS_MAP,
    errorResponseBodyEncoder: encodeOpenApiErrorBody,
    clientInterceptors: [
      createAccessMetaInterceptor('openapi'),
      ...devInputInterceptors(options.env),
    ],
    plugins: [
      // 自动把 GET QueryString 中的数字/布尔字符串按 Zod Schema 强转为目标类型，避免分页与布尔筛选报 400
      new SmartCoercionHandlerPlugin<OrpcHandlerContext<never>>({
        converters: [new ZodToJsonSchemaConverter()],
      }),
      new RequestLimitHandlerPlugin<OrpcHandlerContext<never>>({
        maxBodySize: options.maxBodySize,
      }),
    ],
  })

  const baseContext = options.baseContext ?? (await options.effectRuntime.context())

  const contextDeps = {
    auth: options.auth,
    ...(options.getWideEvent !== undefined ? { getWideEvent: options.getWideEvent } : {}),
  }

  app.all('/api/v1/*', async (request, reply) => {
    const traceId = getReplyTraceId(reply)

    // 从 `/api/v1/<scope>` 解析首段作用域（去除 query string）
    const pathname = request.url.split('?')[0] ?? ''
    const scopeSegment = pathname.split('/')[3] ?? ''
    const scope = isContractScope(scopeSegment) ? scopeSegment : undefined

    // 动态拦死未开启 OpenAPI 的作用域（当前含 /api/v1/admin/*），绝不通过 OpenAPI 暴露管理后台端点
    if (scope !== undefined && !SCOPE_DEFINITIONS[scope].openApi) {
      return sendHttpError(reply, {
        code: 'NOT_FOUND',
        message: `${SCOPE_DEFINITIONS[scope].label}接口不通过 OpenAPI /api/v1 暴露`,
        traceId,
      })
    }

    // Fail-Closed：未知作用域一律按 Bearer 认证，开放作用域按声明取认证模式
    const scopeConfig = scope !== undefined ? SCOPE_DEFINITIONS[scope] : undefined
    const authMode: AuthMode =
      scopeConfig !== undefined &&
      'openApiAuthMode' in scopeConfig &&
      scopeConfig.openApiAuthMode === 'public'
        ? 'public'
        : 'bearer'
    const context = createOrpcRequestContextFromBase(
      baseContext,
      request,
      authMode,
      traceId,
      contextDeps,
    )
    const { matched } = await handler.handle(request, reply, { prefix: '/api/v1', context })

    if (!matched) {
      return sendHttpError(reply, {
        code: 'NOT_FOUND',
        message: formatErrorMessage('NOT_FOUND', { resource: '接口' }),
        traceId,
      })
    }
  })
}
