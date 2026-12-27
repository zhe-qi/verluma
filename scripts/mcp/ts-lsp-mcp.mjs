#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { LspClient } from '@0xdeafcafe/tslsp-mcp/dist/lsp-client.js'
import { registerTools } from '@0xdeafcafe/tslsp-mcp/dist/mcp.js'
import { findProjectRoot } from '@0xdeafcafe/tslsp-mcp/dist/workspace.js'

const require = createRequire(import.meta.url)
const serverRequire = createRequire(require.resolve('@0xdeafcafe/tslsp-mcp/package.json'))
const { McpServer } = serverRequire('@modelcontextprotocol/sdk/server/mcp.js')
const { StdioServerTransport } = serverRequire('@modelcontextprotocol/sdk/server/stdio.js')

// 直接启动当前 TypeScript 依赖的原生二进制，避免将 Node 启动脚本当作 Windows 可执行文件。
const tsRequire = createRequire(require.resolve('typescript/package.json'))
const platformPackage = tsRequire.resolve(
  `@typescript/typescript-${process.platform}-${process.arch}/package.json`,
)
const binPath = join(
  dirname(platformPackage),
  'lib',
  process.platform === 'win32' ? 'tsc.exe' : 'tsc',
)

// 上游同步读取诊断。只在显式诊断或代码操作期间保存结果，避免并发调用互相覆盖。
const pulls = new AsyncLocalStorage()

class TypeScriptClient extends LspClient {
  // 上游单文件和批量同步都固定发送 typescript，首个打开的 TSX 会被当成普通 TS 解析。
  notify(method, params) {
    if (method === 'textDocument/didOpen' && params.textDocument.uri.endsWith('.tsx')) {
      params.textDocument.languageId = 'typescriptreact'
    }
    return super.notify(method, params)
  }

  async refreshOpenFiles(all) {
    // 先同步所有已打开的依赖，再请求消费方诊断。仅看消费方 mtime 会漏掉依赖变化。
    await Promise.all(
      [...this.opened.keys()].map(async (uri) => {
        try {
          await super.syncOpen(fileURLToPath(uri))
        } catch (error) {
          if (error.code !== 'ENOENT') {
            throw error
          }
          this.opened.delete(uri)
          this.notify('textDocument/didClose', { textDocument: { uri } })
          this.notify('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 3 }] })
        }
      }),
    )
    if (all) {
      await Promise.all([...this.opened.keys()].map((uri) => this.pull(uri)))
    }
  }

  async pull(uri) {
    const report = await this.request('textDocument/diagnostic', { textDocument: { uri } })
    if (!Array.isArray(report?.items)) {
      throw new Error('TypeScript 未返回完整诊断，当前结果未知')
    }
    const { results } = pulls.getStore()
    if (!results.has(this)) {
      results.set(this, new Map())
    }
    results.get(this).set(uri, report.items)
  }

  async syncOpen(path) {
    const uri = await super.syncOpen(path)
    if (pulls.getStore()) {
      await this.pull(uri)
    }
    return uri
  }

  diagnosticsFor(uri) {
    return pulls.getStore().results.get(this)?.get(uri)
  }

  diagnosticsAll() {
    return pulls.getStore().results.get(this)?.entries() ?? []
  }
}

const verbose = process.env.TSLSP_MCP_VERBOSE === '1' || process.env.TSLSP_VERBOSE === '1'
const log = verbose ? (line) => process.stderr.write(`${line}\n`) : undefined
const clients = new Map()

async function forRoot(root) {
  let client = clients.get(root)
  if (!client) {
    client = new TypeScriptClient({ binPath, rootPath: root, log })
    clients.set(root, client)
  }
  await client.ready()
  const pending = pulls.getStore()
  if (pending) {
    if (!pending.roots.has(root)) {
      pending.roots.set(root, client.refreshOpenFiles(pending.all))
    }
    await pending.roots.get(root)
  } else {
    await client.ensureProjectSeeded()
  }
  return client
}

const pool = {
  forRoot,
  async forFile(filePath) {
    const absolutePath = resolve(filePath)
    const root = findProjectRoot(absolutePath)
    if (!root) {
      throw new Error(`找不到 ${absolutePath} 所属的 tsconfig.json`)
    }
    return { client: await forRoot(root), root }
  },
  roots: () => [...clients.keys()],
}

const server = new McpServer({ name: 'tslsp-mcp', version: '0.1.0' })
const transport = new StdioServerTransport()
registerTools(
  {
    registerTool(name, config, handler) {
      if (name !== 'diagnostics' && name !== 'code_action') {
        return server.registerTool(name, config, handler)
      }
      return server.registerTool(name, config, async (input, extra) => {
        const all = !input.file && !input.files?.length
        const request = { all, roots: new Map(), results: new Map() }
        const result = await pulls.run(request, () => handler(input, extra))
        if (all && !result.isError && !request.results.size) {
          return {
            isError: true,
            content: [{ type: 'text', text: '尚未打开文件，请指定诊断路径' }],
          }
        }
        return result
      })
    },
  },
  { pool, cwd: process.cwd() },
)
server.server.onclose = () =>
  Promise.allSettled([...clients.values()].map((client) => client.dispose()))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void server.close())
}
await server.connect(transport)
