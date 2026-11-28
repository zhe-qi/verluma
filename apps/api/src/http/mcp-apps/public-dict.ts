import { type McpServer, type RegisteredTool } from '@modelcontextprotocol/server'

import { loadPublicDictHtml } from './public-dict-html.ts'

const DICT_TOOL = 'dicts_getByCode'
const DICT_APP_URI = 'ui://verluma/public-dict.html'
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

export function registerPublicDictApp(server: McpServer, tools: Record<string, RegisteredTool>) {
  const tool = tools[DICT_TOOL]
  if (!tool) {
    return
  }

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
