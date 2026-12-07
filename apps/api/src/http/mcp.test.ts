import { implement } from '@orpc/server'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { moduleManifest as dictsModule } from '#features/dicts/module'
import { DictCodeInputSchema, contractRoute, publicProcedure } from '@verluma/contract'

import { createPublicMcpHandler, type McpEnhancer } from './mcp.ts'

const DICT_APP_URI = 'ui://verluma/public-dict.html'
const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app'

const publicDictContract = {
  getByCode: publicProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts/{code}',
        summary: '获取公开字典的启用字典项列表',
      }),
    )
    .input(DictCodeInputSchema)
    .output(
      z.object({
        code: z.string(),
        name: z.string(),
        items: z.array(z.object({ value: z.string(), label: z.string() })),
      }),
    ),
}

/** 最小 public router：只保留 MCP 通用注册器需要的「契约路径 + GET + 只读处理」三要素。 */
function createPublicDictProbeRouter() {
  const impl = implement(publicDictContract)
  // 工具名由契约路径拼接（`dicts_getByCode`），这里保持与真实 dicts 切片相同的层级
  return {
    dicts: impl.router({
      getByCode: impl.getByCode.handler(({ input }) => ({
        code: input.code,
        name: '公开字典',
        items: [{ value: 'active', label: '启用' }],
      })),
    }),
  }
}

interface JsonRpcResponse {
  readonly result?: unknown
  readonly error?: unknown
}

/**
 * 官方 transport 对带 `_meta` 信封的现代请求回 JSON，对旧版 Streamable HTTP 请求回 SSE 帧，
 * 这里按响应 `content-type` 二选一解析，避免用例绑定某一种帧格式。
 */
async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
  expect(response.status).toBe(200)
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    return (await response.json()) as JsonRpcResponse
  }
  const payload = (await response.text())
    .split('\n\n')
    .flatMap((frame) =>
      frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim()),
    )
    .filter((data) => data.startsWith('{'))
    .at(-1)
  if (payload === undefined) {
    throw new Error('未找到可解析的 MCP 响应帧')
  }
  return JSON.parse(payload) as JsonRpcResponse
}

function createMcpHarness(enhancers: readonly McpEnhancer[]) {
  const handler = createPublicMcpHandler(createPublicDictProbeRouter(), () => ({}), enhancers)
  return async (method: string, params?: unknown) =>
    readJsonRpc(
      await handler.fetch(
        new Request('http://internal/api/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
      ),
    )
}

describe('MCP 通用注册器', () => {
  it('没有模块增强时仍按契约注册 GET 工具，且不引入任何字典专属资源', async () => {
    const call = createMcpHarness([])

    const tools = await call('tools/list')
    expect(tools.result).toMatchObject({ tools: [{ name: 'dicts_getByCode' }] })
    expect(JSON.stringify(tools.result)).not.toContain(DICT_APP_URI)

    // 未注册任何资源时服务端不声明 resources 能力，通用注册器不感知字典界面
    expect((await call('resources/list')).error).toMatchObject({ code: -32601 })

    expect(
      (
        await call('tools/call', {
          name: 'dicts_getByCode',
          arguments: { code: 'record_status' },
        })
      ).result,
    ).toMatchObject({ structuredContent: { code: 'record_status' } })

    // 缺参只能落到通用契约校验，字典专属的编码补全不由通用注册器提供
    const missing = await call('tools/call', { name: 'dicts_getByCode', arguments: {} })
    expect(missing.result).toMatchObject({ isError: true })
    expect(JSON.stringify(missing.result)).not.toContain('字典编码')
  })

  it('挂入 dicts 模块的 mcpEnhancers 后注册公开字典 UI Resource 与工具元数据', async () => {
    const enhancers = dictsModule.contributes.mcpEnhancers
    expect(enhancers).toHaveLength(1)
    const call = createMcpHarness(enhancers)

    expect((await call('tools/list')).result).toMatchObject({
      tools: [
        expect.objectContaining({
          name: 'dicts_getByCode',
          _meta: { ui: { resourceUri: DICT_APP_URI } },
        }),
      ],
    })

    expect((await call('resources/list')).result).toMatchObject({
      resources: [expect.objectContaining({ uri: DICT_APP_URI, mimeType: MCP_APP_MIME_TYPE })],
    })

    // 增强后仍保留公开范围：工具调用结果由契约输出 Schema 约束
    expect(
      (
        await call('tools/call', {
          name: 'dicts_getByCode',
          arguments: { code: 'record_status' },
        })
      ).result,
    ).toMatchObject({ structuredContent: { code: 'record_status', name: '公开字典' } })

    // 缺参交由字典模块的编码补全接管：无表单能力时给出字典专属提示
    const missing = await call('tools/call', { name: 'dicts_getByCode', arguments: {} })
    expect(missing.result).toMatchObject({ isError: true })
    expect(JSON.stringify(missing.result)).toContain('字典编码')
  })
})
