import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import { runScript, tryAsync } from '../effect-script.ts'

// 用服务端安装的同版 SDK 完成 stdio 握手，验证仓库实际启动的适配器。
const require = createRequire(import.meta.url)
const serverRequire = createRequire(require.resolve('@0xdeafcafe/tslsp-mcp/package.json'))
const { Client } = serverRequire('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = serverRequire('@modelcontextprotocol/sdk/client/stdio.js')
const server = fileURLToPath(new URL('./ts-lsp-mcp.mjs', import.meta.url))

const main = Effect.gen(function* () {
  const fixture = yield* Effect.acquireRelease(
    tryAsync(() => mkdtempDisposable(join(tmpdir(), 'verluma-mcp-'))),
    (directory) => tryAsync(() => directory.remove()).pipe(Effect.orDie),
  )
  yield* tryAsync(() => mkdir(join(fixture.path, 'app')))
  const files = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { noEmit: true, jsx: 'preserve' } }),
    'app/tsconfig.json': JSON.stringify({ compilerOptions: { noEmit: true } }),
    'app/child.ts':
      "import { originalValue } from '../value'\nexport const child: number = originalValue\n",
    'value.ts': 'export const originalValue = 1\n',
    'view.tsx':
      'declare function Badge(props: { count: number }): null\nexport const view = <Badge count={1} />\n',
    'consumer.ts':
      "import { originalValue } from './value'\nexport const result: number = originalValue\n",
  }
  const entries = Object.entries(files)
  yield* Effect.forEach(
    entries,
    ([name, content]) => tryAsync(() => writeFile(join(fixture.path, name), content)),
    { concurrency: 3, discard: true },
  )
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => new Client({ name: 'verluma-smoke', version: '1' })),
    (client) => tryAsync(() => client.close()).pipe(Effect.orDie),
  )
  yield* tryAsync(async () => {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [server],
        cwd: fixture.path,
      }),
    )
    const { tools }: { tools: Array<{ name: string }> } = await client.listTools()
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
    async function call(name: string, args: Record<string, unknown>) {
      const result: { content: Array<{ text?: string }>; isError?: boolean } =
        await client.callTool({ name, arguments: args })
      const text = result.content.map((item) => item.text).join('\n')
      assert.ok(!result.isError, text)
      return text
    }
    const diagnostics = (file?: string) => call('diagnostics', file ? { file } : {})
    // 对同一份磁盘输入核对编译器和常驻连接，避免工具刷新与真实编译结果分叉。
    const compareConsumer = async (expected?: 2322 | 2307) => {
      const tsc = join(dirname(require.resolve('typescript/package.json')), 'bin/tsc')
      const result = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false'], {
        cwd: fixture.path,
        encoding: 'utf8',
      })
      // TypeScript 7.1 在 --noEmit 下报告类型错误时返回 2，下面再核对具体诊断。
      assert.equal(result.status, expected ? 2 : 0, result.stderr || result.stdout)
      const report = await diagnostics('consumer.ts')
      if (expected) {
        assert.match(result.stdout, new RegExp('consumer\\.ts.*error TS' + expected + ':'))
        assert.match(report, new RegExp('consumer\\.ts:.*' + expected))
      } else {
        assert.match(report, /no diagnostics/)
      }
    }
    await assert.rejects(diagnostics('missing.ts'))
    await assert.rejects(diagnostics(), /尚未打开文件/)
    // 首个打开的文件决定首次解析语言，先打开普通 .ts 会掩盖 TSX 误诊。
    assert.match(await diagnostics('view.tsx'), /no diagnostics/)
    await diagnostics('value.ts')
    await compareConsumer()
    // 子项目有独立的语言服务，修改根项目依赖后直接检查子项目。
    const child = () => diagnostics('app/child.ts')
    assert.match(await child(), /no diagnostics/)
    // 只改依赖，消费方 mtime 不变。保持同一连接，覆盖同步后和汇总时的诊断刷新。
    await writeFile(join(fixture.path, 'value.ts'), "export const originalValue = 'changed'\n")
    assert.match(await child(), /child\.ts:2:.*2322/)
    await diagnostics('value.ts')
    await compareConsumer(2322)
    assert.match(
      await call('diagnostics', { files: ['consumer.ts', 'value.ts'] }),
      /consumer\.ts:2:.*2322/,
    )
    assert.match(await diagnostics(), /consumer\.ts:2:.*2322/)
    await call('code_action', { file: 'consumer.ts', line: 1, character: 14 })
    await writeFile(join(fixture.path, 'value.ts'), files['value.ts'])
    assert.match(await diagnostics(), /no diagnostics/)
    await compareConsumer()
    await unlink(join(fixture.path, 'value.ts'))
    assert.match(await diagnostics(), /consumer\.ts:1:.*2307/)
    await compareConsumer(2307)
    assert.match(await child(), /child\.ts:1:.*2307/)
    await writeFile(join(fixture.path, 'value.ts'), files['value.ts'])
    assert.match(await child(), /no diagnostics/)
    await compareConsumer()
    const preview = await call('rename', {
      file: 'value.ts',
      line: 0,
      character: 13,
      new_name: 'updatedValue',
      dry_run: true,
    })
    assert.match(preview, /\[preview\]/)
    assert.match(preview, /value\.ts/)
    assert.match(preview, /consumer\.ts/)
    assert.match(preview, /updatedValue/)
  })
  yield* Effect.forEach(
    entries,
    ([name, content]) =>
      tryAsync(async () => {
        assert.equal(
          await readFile(join(fixture.path, name), 'utf8'),
          content,
          `预览改写了 ${name}`,
        )
      }),
    { concurrency: 3, discard: true },
  )
  console.log('✓ MCP 工具清单、跨文件诊断与 tsc 对照、重命名预览通过，原文件内容一致。')
})

await runScript(Effect.scoped(main))
