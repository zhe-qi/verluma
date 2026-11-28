import { AsyncLocalStorage } from 'node:async_hooks'

import { type AnyRouter } from '@orpc/server'
import { type Context } from 'effect'
import { type FastifyInstance } from 'fastify'

import { MCP_CONTRACT_SCOPES, type ContractScope } from '@verluma/contract'
import { type EffectRuntimeLike } from '@verluma/runtime'

import { createPublicContextFromBase, toWebHeaders } from '../context.ts'
import { createPublicMcpHandler } from '../mcp.ts'

export interface McpPluginOptions {
  readonly routers: Record<ContractScope, AnyRouter>
  readonly effectRuntime: EffectRuntimeLike
  readonly baseContext?: Context.Context<never>
}

/**
 * 作用域 5（`/api/mcp`）：把声明了 `mcp: true` 的契约过程暴露为 MCP 工具（无状态 JSON-RPC over HTTP）。
 * 使用官方 `@modelcontextprotocol/server` 的 `createMcpHandler`，通过 `AsyncLocalStorage` 透传当前请求的 `X-Trace-Id`。
 * 当仅有一个 MCP 作用域时直接传入该 router，保持既有工具名（如 `dicts_getByCode`、`params_list`）稳定不变。
 */
export async function mcpPlugin(app: FastifyInstance, options: McpPluginOptions): Promise<void> {
  const [firstScope, ...restScopes] = MCP_CONTRACT_SCOPES
  if (firstScope === undefined) {
    return
  }

  const baseContext = options.baseContext ?? (await options.effectRuntime.context())
  const mcpRouter: AnyRouter =
    restScopes.length === 0
      ? options.routers[firstScope]
      : Object.fromEntries(MCP_CONTRACT_SCOPES.map((scope) => [scope, options.routers[scope]]))

  const traceIdStore = new AsyncLocalStorage<string>()
  const handler = createPublicMcpHandler(mcpRouter, () =>
    createPublicContextFromBase(baseContext, traceIdStore.getStore() ?? 'mcp-call'),
  )

  app.addHook('onClose', async () => {
    await handler.close()
  })

  app.post('/api/mcp', async (request, reply) => {
    const traceId = String(reply.getHeader('x-trace-id') ?? 'mcp-call')
    const headers = toWebHeaders(request)
    // 官方 transport 要求同时声明 JSON 与 SSE 能力；服务端固定以 JSON 响应，故这里只补声明
    if (!headers.get('accept')?.includes('text/event-stream')) {
      headers.set('accept', 'application/json, text/event-stream')
    }

    const body = request.body === undefined ? undefined : JSON.stringify(request.body)
    const webRequest = new Request(new URL(request.url, 'http://internal'), {
      method: 'POST',
      headers,
      ...(body !== undefined ? { body } : {}),
    })

    const response = await traceIdStore.run(traceId, () => handler.fetch(webRequest))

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
