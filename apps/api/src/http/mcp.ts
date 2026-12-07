import { McpServer, createMcpHandler, type RegisteredTool } from '@modelcontextprotocol/server'
import { McpRegistrar } from '@orpc/mcp'
import { type AnyRouter } from '@orpc/server'
import { ZodToJsonSchemaConverter } from '@orpc/zod'

import { getOpenAPIMeta } from './openapi.ts'

/**
 * 模块对 MCP 工具面的增强签名：只拿到通用 `McpServer` 与本次已注册的工具表，
 * 用于挂 UI Resource、工具元数据或参数补全，不得感知其他业务切片。
 */
export type McpEnhancer = (server: McpServer, tools: Record<string, RegisteredTool>) => void

/**
 * 基于官方 `@modelcontextprotocol/server` 构造无状态 MCP HTTP handler：
 * - 用 `McpRegistrar` 把 public 契约中的只读 GET 过程注册成工具（一份 Contract 同时输出 RPC / OpenAPI / MCP）；
 * - 每个请求由工厂新建 `McpServer`，不保留会话状态，适合无状态水平扩展；
 * - 采用官方默认协商策略：现代请求回 JSON，旧版 Streamable HTTP 请求回 SSE 帧；
 * - 通用注册到此为止，业务专属增强由各模块通过 `mcpEnhancers` 扩展点追加。
 */
export function createPublicMcpHandler(
  publicRouter: AnyRouter,
  createContext: () => unknown,
  mcpEnhancers: readonly McpEnhancer[],
) {
  const registrar = new McpRegistrar(publicRouter, {
    converters: [new ZodToJsonSchemaConverter()],
    // 仅暴露公开域中的只读 GET 过程，防止写接口误暴露给外部 AI Agent
    filter: (contract) => getOpenAPIMeta(contract as never)?.method === 'GET',
  })

  return createMcpHandler(async () => {
    const server = new McpServer({ name: 'verluma-mcp', version: '0.1.0' })
    const { tools } = await registrar.register(server, { context: createContext as never })
    for (const enhance of mcpEnhancers) {
      enhance(server, tools)
    }
    return server
  })
}
