#!/usr/bin/env node
// 跨平台 TypeScript 7 MCP 入口：
// 1. 直接复用仓库锁定的 `typescript@7.0.2` 原生 Go 编译器（`bin/tsc --lsp --stdio`），
//    无需额外安装预发布 `@typescript/native-preview`，并经 `process.execPath` 规避 Windows spawn EFTYPE。
// 2. TS 7 原生 LSP 仅提供 pull diagnostics（textDocument/diagnostic），
//    而 tslsp-mcp 的 diagnostics 工具依赖 push 事件；这里在打开文件后主动拉取一次并回填缓存。
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

const require = createRequire(import.meta.url)
const childProcess = require('node:child_process')
const originalSpawn = childProcess.spawn
const ts7TscBin = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')

childProcess.spawn = function patchedSpawn(command, args, options) {
  if (typeof command === 'string' && (command === ts7TscBin || command.endsWith('.js'))) {
    return originalSpawn(process.execPath, [command, ...(args ?? [])], options)
  }
  return originalSpawn(command, args, options)
}

const { LspClient } = await import('@0xdeafcafe/tslsp-mcp/dist/lsp-client.js')
const { LspPool, findProjectRoot } = await import('@0xdeafcafe/tslsp-mcp/dist/workspace.js')

const originalSyncOpen = LspClient.prototype.syncOpen

LspClient.prototype.syncOpen = async function syncOpenWithPullDiagnostics(filePath) {
  const uri = await originalSyncOpen.call(this, filePath)
  const opened = this.opened.get(uri)
  this.pulledMtime ??= new Map()
  if (opened === undefined || this.pulledMtime.get(uri) === opened.mtimeMs) {
    return uri
  }
  try {
    const pulled = await this.request('textDocument/diagnostic', { textDocument: { uri } }, 30_000)
    this.diagnostics.set(uri, pulled?.items ?? [])
    this.pulledMtime.set(uri, opened.mtimeMs)
  } catch (error) {
    this.log(`拉取 TypeScript 诊断失败，下次打开时重试：${error.message}`)
  }
  return uri
}

LspPool.prototype.forRoot = async function forRootWithTs7(rootPath) {
  let client = this.clients.get(rootPath)
  if (!client) {
    client = new LspClient({ binPath: ts7TscBin, rootPath, log: this.log })
    this.clients.set(rootPath, client)
  }
  await client.ready()
  await client.ensureProjectSeeded()
  return client
}

LspPool.prototype.forFile = async function forFileWithTs7(filePath) {
  const abs = isAbsolute(filePath) ? filePath : resolve(filePath)
  const root = findProjectRoot(abs)
  if (!root) {
    throw new Error(`找不到 ${abs} 所属的 tsconfig.json`)
  }
  const client = await this.forRoot(root)
  return { client, root }
}

const { start } = await import('@0xdeafcafe/tslsp-mcp/dist/mcp.js')
await start()
