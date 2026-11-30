import { OpenAPIHandler } from '@orpc/openapi/fastify'
import { OpenAPIReferenceHandlerPlugin } from '@orpc/openapi/plugins'
import { type AnyRouter } from '@orpc/server'
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins'
import { type Context } from 'effect'
import { type FastifyInstance } from 'fastify'

import { type AppEnv } from '#infra/env'
import {
  ORPC_ERROR_STATUS_MAP,
  encodeOpenApiErrorBody,
  type OrpcHandlerContext,
} from '#shared/orpc'
import { OPENAPI_CONTRACT_SCOPES, SCOPE_DEFINITIONS, type ContractScope } from '@verluma/contract'
import { formatErrorMessage } from '@verluma/contract/errors'
import { type EffectRuntimeLike } from '@verluma/runtime'

import { generateAdminRpcSpec } from '../admin-rpc-spec.ts'
import { createPublicContextFromBase } from '../context.ts'
import {
  createOpenApiRouter,
  createSingleScopeOpenApiRouter,
  generateOpenApiSpec,
} from '../openapi.ts'
import { getReplyTraceId, sendHttpError } from '../utils.ts'

export interface DocsPluginOptions {
  readonly env: AppEnv
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly routers: Record<ContractScope, AnyRouter>
  readonly maxBodySize: number
}

const DOCS_PATHS = ['/doc', '/spec.json'] as const
const ADMIN_SPEC_PATH = '/spec/admin.json'

/**
 * 作用域 3c（`/doc`、`/spec.json` 与 `/spec/<scope>.json`，仅非生产环境注册）：
 * Scalar 在线文档聚合开放 API、管理端 RPC 与 Better Auth 认证规范。
 */
export async function docsPlugin(app: FastifyInstance, options: DocsPluginOptions): Promise<void> {
  const baseContext = options.baseContext ?? (await options.effectRuntime.context())
  const openApiRouter = createOpenApiRouter(options.routers)

  // 同一应用实例内共享生成和序列化结果，热更新建新实例时重新生成。
  let adminSpecJson: Promise<string> | undefined
  app.get(ADMIN_SPEC_PATH, async (_request, reply) => {
    adminSpecJson ??= generateAdminRpcSpec(options.routers.admin)
      .then((spec) => JSON.stringify(spec))
      .catch((error: unknown) => {
        adminSpecJson = undefined
        throw error
      })
    return reply.type('application/json; charset=utf-8').send(await adminSpecJson)
  })

  // 各作用域独立快照：/spec/client.json、/spec/public.json ...
  for (const scope of OPENAPI_CONTRACT_SCOPES) {
    app.get(`/spec/${scope}.json`, async (_request, reply) => {
      const spec = await generateOpenApiSpec(
        createSingleScopeOpenApiRouter(scope, options.routers[scope]),
        options.env,
        { title: `Verluma ${SCOPE_DEFINITIONS[scope].label} API（${scope}）` },
      )
      return reply.code(200).send(spec)
    })
  }

  const handler = new OpenAPIHandler<OrpcHandlerContext<never>>(openApiRouter, {
    errorStatusMap: ORPC_ERROR_STATUS_MAP,
    errorResponseBodyEncoder: encodeOpenApiErrorBody,
    plugins: [
      new RequestLimitHandlerPlugin<OrpcHandlerContext<never>>({
        maxBodySize: options.maxBodySize,
      }),
      new OpenAPIReferenceHandlerPlugin<OrpcHandlerContext<never>, 'scalar'>({
        spec: () => generateOpenApiSpec(openApiRouter, options.env),
        specPath: '/spec.json',
        docsPath: '/doc',
        provider: 'scalar',
        docsTitle: 'Verluma API 文档',
        providerConfig: {
          // 显式置空以覆盖 @orpc/openapi 默认注入的内联 content，避免 Scalar 忽略 sources 或重复渲染
          content: undefined,
          sources: [
            { title: '全部开放 API', slug: 'all', url: '/spec.json', default: true },
            { title: '管理端（admin）', slug: 'admin', url: ADMIN_SPEC_PATH },
            ...OPENAPI_CONTRACT_SCOPES.map((scope) => ({
              title: `${SCOPE_DEFINITIONS[scope].label}（${scope}）`,
              slug: scope,
              url: `/spec/${scope}.json`,
            })),
            {
              title: '认证服务（Better Auth）',
              slug: 'auth',
              url: '/api/auth/open-api/generate-schema',
            },
          ],
        },
      }),
    ],
  })

  for (const path of DOCS_PATHS) {
    app.get(path, async (request, reply) => {
      const traceId = getReplyTraceId(reply)
      const context = createPublicContextFromBase(baseContext, traceId)
      const { matched } = await handler.handle(request, reply, { context })

      if (!matched) {
        return sendHttpError(reply, {
          code: 'NOT_FOUND',
          message: formatErrorMessage('NOT_FOUND', { resource: '文档路由' }),
          traceId,
        })
      }
    })
  }
}
