import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  acceptedContent,
  createMcpHandler,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type RegisteredTool,
  type ToolCallback,
} from '@modelcontextprotocol/server'
import { McpRegistrar } from '@orpc/mcp'
import { type AnyRouter } from '@orpc/server'
import { ZodToJsonSchemaConverter } from '@orpc/zod'
import { z } from 'zod'

import { DictCodeInputSchema } from '@verluma/contract'

import { registerPublicDictApp } from './mcp-apps/public-dict.ts'
import { getOpenAPIMeta } from './openapi.ts'

const dictCode = DictCodeInputSchema.shape.code
const DictElicitationSchema = z.object({
  // 表单只支持有限的字符串约束，答案仍按业务契约校验编码格式。
  code: z
    .string()
    .min(dictCode.minLength ?? 1)
    .max(dictCode.maxLength ?? 64),
})

/**
 * 基于官方 `@modelcontextprotocol/server` 构造无状态 MCP HTTP handler：
 * - 用 `McpRegistrar` 把 public 契约中的只读 GET 过程注册成工具（一份 Contract 同时输出 RPC / OpenAPI / MCP）；
 * - 每个请求由工厂新建 `McpServer`，不保留会话状态，适合无状态水平扩展；
 * - 采用官方默认协商策略：现代请求回 JSON，旧版 Streamable HTTP 请求回 SSE 帧。
 */
export function createPublicMcpHandler(publicRouter: AnyRouter, createContext: () => unknown) {
  const registrar = new McpRegistrar(publicRouter, {
    converters: [new ZodToJsonSchemaConverter()],
    // 仅暴露公开域中的只读 GET 过程，防止写接口误暴露给外部 AI Agent
    filter: (contract) => getOpenAPIMeta(contract as never)?.method === 'GET',
  })

  return createMcpHandler(async () => {
    const server = new McpServer({ name: 'verluma-mcp', version: '0.1.0' })
    const { tools } = await registrar.register(server, { context: createContext as never })
    addDictElicitation(tools.dicts_getByCode)
    registerPublicDictApp(server, tools)
    return server
  })
}

function addDictElicitation(tool: RegisteredTool | undefined): void {
  if (!tool) {
    return
  }

  const lookup = tool.handler as ToolCallback<typeof DictCodeInputSchema>
  const field = 'dictCode'
  tool.update({
    paramsSchema: DictCodeInputSchema.partial(),
    callback: (args, ctx) => {
      const supplied = DictCodeInputSchema.safeParse(args)
      if (supplied.success) {
        return lookup(supplied.data, ctx)
      }

      const responses = ctx.mcpReq.inputResponses
      const answer = inputResponse(responses, field)
      if (answer.kind === 'elicit' && answer.action !== 'accept') {
        return { isError: true, content: [{ type: 'text', text: '已取消字典查询。' }] }
      }
      const entered = acceptedContent(responses, field, DictCodeInputSchema)
      if (entered !== undefined) {
        return lookup(entered, ctx)
      }
      const envelope:
        | Partial<Record<typeof CLIENT_CAPABILITIES_META_KEY, ClientCapabilities>>
        | undefined = ctx.mcpReq.envelope
      const elicitation = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation
      if (
        elicitation === undefined ||
        (elicitation.form === undefined && elicitation.url !== undefined)
      ) {
        return {
          isError: true,
          content: [{ type: 'text', text: '请在工具参数中提供有效的字典编码 code。' }],
        }
      }
      return inputRequired({
        inputRequests: {
          [field]: inputRequired.elicit({
            message: '请输入要查询的公开字典编码，例如 record_status。',
            requestedSchema: DictElicitationSchema,
          }),
        },
      })
    },
  })
}
