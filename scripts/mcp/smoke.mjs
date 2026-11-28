import assert from 'node:assert/strict'
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// 用服务端安装的同版 SDK 完成 stdio 握手，验证仓库实际启动的适配器。
const require = createRequire(import.meta.url)
const serverRequire = createRequire(require.resolve('@0xdeafcafe/tslsp-mcp/package.json'))
const { Client } = serverRequire('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = serverRequire('@modelcontextprotocol/sdk/client/stdio.js')
const server = fileURLToPath(new URL('./ts-lsp-mcp.mjs', import.meta.url))

await using fixture = await mkdtempDisposable(join(tmpdir(), 'verluma-mcp-'))
const files = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { noEmit: true } }),
  'value.ts': 'export const originalValue = 1\n',
  'consumer.ts': "import { originalValue } from './value'\nexport const result = originalValue\n",
}
await Promise.all(
  Object.entries(files).map(([name, content]) => writeFile(join(fixture.path, name), content)),
)

const client = new Client({ name: 'verluma-smoke', version: '1' })
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [server],
      cwd: fixture.path,
    }),
  )
  const { tools } = await client.listTools()
  for (const name of [
    'find_symbol',
    'definition',
    'references',
    'hover',
    'diagnostics',
    'rename',
  ]) {
    assert.ok(
      tools.some((tool) => tool.name === name),
      `缺少 MCP 工具 ${name}`,
    )
  }
  const result = await client.callTool({
    name: 'rename',
    arguments: {
      file: 'value.ts',
      line: 0,
      character: 13,
      new_name: 'updatedValue',
      dry_run: true,
    },
  })
  const preview = result.content.map((item) => item.text).join('\n')
  assert.ok(!result.isError, preview)
  assert.match(preview, /\[preview\]/)
  assert.match(preview, /value\.ts/)
  assert.match(preview, /consumer\.ts/)
  assert.match(preview, /updatedValue/)
  await Promise.all(
    Object.entries(files).map(async ([name, content]) => {
      assert.equal(await readFile(join(fixture.path, name), 'utf8'), content, `预览改写了 ${name}`)
    }),
  )
  console.log('✓ MCP 工具清单与跨文件重命名预览通过，原文件内容一致。')
} finally {
  await client.close()
}
