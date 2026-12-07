import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type McpServer,
  type RegisteredTool,
  type ToolCallback,
} from '@modelcontextprotocol/server'
import { z } from 'zod'

import { loadPublicDictHtml } from '#http/mcp-apps/public-dict-html'
import { DictCodeInputSchema } from '@verluma/contract'

const DICT_TOOL = 'dicts_getByCode'
const DICT_APP_URI = 'ui://verluma/public-dict.html'
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

const dictCode = DictCodeInputSchema.shape.code
/** 表单只支持有限的字符串约束，答案仍按业务契约校验编码格式。 */
const DictElicitationSchema = z.object({
  code: z
    .string()
    .min(dictCode.minLength ?? 1)
    .max(dictCode.maxLength ?? 64),
})

/**
 * `dicts` 对 MCP 工具面的贡献：公开字典工具的 UI Resource、展示元数据与编码补全。
 * 通用 MCP 注册器只认契约路径，字典专属字段（`code` 提问、HTML 界面）全部留在本模块内。
 */
export function enhancePublicDictMcp(
  server: McpServer,
  tools: Record<string, RegisteredTool>,
): void {
  const tool = tools[DICT_TOOL]
  if (tool === undefined) {
    return
  }
  registerPublicDictApp(server, tool)
  addDictElicitation(tool)
}

function registerPublicDictApp(server: McpServer, tool: RegisteredTool): void {
  const metadata = {
    title: '公开字典',
    description: '按编码查看公开字典的启用字典项',
    mimeType: MCP_APP_MIME_TYPE,
  }
  server.registerResource('public-dict', DICT_APP_URI, metadata, async () => ({
    contents: [
      { uri: DICT_APP_URI, mimeType: MCP_APP_MIME_TYPE, text: await loadPublicDictHtml() },
    ],
  }))
  tool.update({ _meta: { ...tool._meta, ui: { resourceUri: DICT_APP_URI } } })
}

function addDictElicitation(tool: RegisteredTool): void {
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
