import { AsyncLocalStorage } from 'node:async_hooks'

import { DEFAULT_MAX_REQUEST_BODY_SIZE } from '@modelcontextprotocol/server'
import { type AnyRouter } from '@orpc/server'
import { type Context } from 'effect'
import { type FastifyInstance } from 'fastify'

import { MCP_CONTRACT_SCOPES, type ContractScope } from '@verluma/contract'
import { type EffectRuntimeLike } from '@verluma/runtime'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import { createPublicContextFromBase, toWebHeaders, type HttpContextDeps } from '../context.ts'
import { createPublicMcpHandler } from '../mcp.ts'

export interface McpPluginOptions extends Pick<HttpContextDeps, 'getWideEvent'> {
  readonly routers: Record<ContractScope, AnyRouter>
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
  readonly maxBodySize: number
}

/**
 * 作用域 5（`/api/mcp`）：把声明了 `mcp: true` 的契约过程暴露为 MCP 工具（无状态 JSON-RPC over HTTP）。
 * 使用官方 `@modelcontextprotocol/server` 的 `createMcpHandler`，通过 `AsyncLocalStorage` 透传当前请求的 `X-Trace-Id`。
 * 工具名直接取自契约路径（如 `dicts_getByCode`、`params_list`），因此单 MCP 作用域下必须原样传入该 router，
 * 不得再包一层作用域前缀；业务专属增强由注册表中各模块的 `mcpEnhancers` 追加。
 */
export async function mcpPlugin(app: FastifyInstance, options: McpPluginOptions): Promise<void> {
  const [mcpScope, ...extraScopes] = MCP_CONTRACT_SCOPES
  if (mcpScope === undefined) {
    return
  }
  if (extraScopes.length > 0) {
    // 多作用域会让工具名与契约路径脱钩（`<scope>_<path>`），必须先显式设计命名前缀再开放。
    throw new Error(`MCP 仅支持单一契约作用域，额外声明：${extraScopes.join('、')}`)
  }

  const baseContext = options.baseContext ?? (await options.effectRuntime.context())
  const mcpRouter: AnyRouter = options.routers[mcpScope]

  const requestContext = new AsyncLocalStorage<ReturnType<typeof createPublicContextFromBase>>()
  const handler = createPublicMcpHandler(
    mcpRouter,
    () => requestContext.getStore() ?? createPublicContextFromBase(baseContext, 'mcp-call'),
    moduleRegistry.mcpEnhancers,
  )

  app.addHook('onClose', async () => {
    await handler.close()
  })

  // 无状态入口没有独立事件流或可终止的会话。
  app.route({
    method: ['GET', 'DELETE'],
    url: '/api/mcp',
    handler: async (_request, reply) => reply.header('allow', 'POST').code(405).send(),
  })
  // 传入 parsedBody 时 SDK 不再读取和限长，由 Fastify 对原始请求执行两者中更小的上限。
  const bodyLimit = Math.min(options.maxBodySize, DEFAULT_MAX_REQUEST_BODY_SIZE)
  app.post('/api/mcp', { bodyLimit }, async (request, reply) => {
    const traceId = String(reply.getHeader('x-trace-id') ?? 'mcp-call')
    const webRequest = new Request(new URL(request.url, 'http://internal'), {
      method: 'POST',
      headers: toWebHeaders(request),
    })

    const context = createPublicContextFromBase(
      baseContext,
      traceId,
      options.getWideEvent?.(request),
    )
    const response = await requestContext.run(context, () =>
      handler.fetch(webRequest, { parsedBody: request.body }),
    )

    reply.code(response.status)
    response.headers.forEach((value, key) => {
      // content-length 交由 Fastify 依据实际 Buffer 重新计算
      if (key.toLowerCase() !== 'content-length') {
        reply.header(key, value)
      }
    })

    return reply.send(Buffer.from(await response.arrayBuffer()))
  })
}
