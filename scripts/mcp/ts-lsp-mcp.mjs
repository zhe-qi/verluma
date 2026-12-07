#!/usr/bin/env node
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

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

class TypeScriptClient extends LspClient {
  #pullDiagnostics = new Map()

  // TS 7 提供拉取式诊断，通过实例自身的缓存实现上游工具的同步读取接口。
  async syncOpen(filePath) {
    const { mtimeMs } = await stat(filePath)
    const uri = await super.syncOpen(filePath)
    if (this.#pullDiagnostics.get(uri)?.mtimeMs !== mtimeMs) {
      try {
        const report = await this.request('textDocument/diagnostic', { textDocument: { uri } })
        this.#pullDiagnostics.set(uri, { mtimeMs, items: report.items })
      } catch (error) {
        log?.(`拉取 TypeScript 诊断失败，下次打开时重试：${error.message}`)
      }
    }
    return uri
  }

  diagnosticsFor(uri) {
    return this.#pullDiagnostics.get(uri)?.items ?? super.diagnosticsFor(uri)
  }

  *diagnosticsAll() {
    for (const [uri, { items }] of this.#pullDiagnostics) {
      yield [uri, items]
    }
  }

  async filesRenamedOnDisk(renames) {
    for (const { oldUri } of renames) {
      this.#pullDiagnostics.delete(oldUri)
    }
    await super.filesRenamedOnDisk(renames)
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
  await client.ensureProjectSeeded()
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
registerTools(server, { pool, cwd: process.cwd() })
server.server.onclose = () =>
  Promise.allSettled([...clients.values()].map((client) => client.dispose()))
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void server.close())
}
await server.connect(transport)
