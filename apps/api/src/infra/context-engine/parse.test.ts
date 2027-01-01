// module:template
import { spawn } from 'node:child_process'
// endmodule
import { hash } from 'node:crypto'
// module:template
import { execPath } from 'node:process'
// endmodule
// module:template
import { fileURLToPath } from 'node:url'
// endmodule

import { expect, it, vi } from 'vitest'

// module:template
import { localParser } from '#testing/context-engine/legacy-parser'
// endmodule
import { locationFor } from '@verluma/contract'

import { parseContextFile, type ContextParser } from './parse.ts'

const signal = new AbortController().signal

// module:template
vi.mock(import('node:child_process'), { spy: true })
// endmodule

it.each(['csv', 'xlsx', 'pdf', 'png', 'jpeg', 'docx', 'pptx'] as const)(
  '没有组件时不接收 %s',
  async (format) => {
    await expect(parseContextFile(format, Buffer.from('项目,金额\n甲,2'), signal)).rejects.toThrow(
      '文件无法解析',
    )
  },
)

it('本机文本不触发外部服务就绪探测', async () => {
  const refresh = vi.fn<NonNullable<ContextParser['refresh']>>()
  const parse = vi.fn<ContextParser['parse']>()
  await parseContextFile('txt', Buffer.from('正文'), signal, { formats: ['pdf'], refresh, parse })
  expect(refresh).not.toHaveBeenCalled()
  expect(parse).not.toHaveBeenCalled()
})

it.each(['txt', 'md'] as const)(
  '无外部模型仍可逐字接入 %s，保留 BOM、CRLF、空行和末尾空白',
  async (format) => {
    const body = '\uFEFF# 规则\r\n\n中文😀  \n'
    const parsed = await parseContextFile(format, Buffer.from(body), signal)
    expect(parsed.body).toBe(body)
    expect(parsed.sourceSha256).toBe(hash('sha256', body))
    expect(locationFor(parsed.sourceMap, 1, 3)).toEqual({
      format,
      reviewRequired: false,
      regions: [{ kind: 'text', firstLine: 1, lastLine: 3 }],
    })
  },
)

it('拒绝不完整的 CSV、过大或非 UTF-8 文本、未配置的格式和已取消的任务', async () => {
  await Promise.all(
    [
      Buffer.alloc(0),
      Buffer.from([255]),
      Buffer.from('a\0'),
      Buffer.from(' \n'),
      Buffer.alloc(16 * 1024 * 1024 + 1),
    ].map((input) =>
      expect(parseContextFile('txt', input, signal)).rejects.toThrow(
        /文件格式或大小无效|文件无法解析/,
      ),
    ),
  )
  await expect(parseContextFile('csv', Buffer.from('A,"未闭合'), signal)).rejects.toThrow(
    '文件无法解析',
  )
  await expect(parseContextFile('csv', Buffer.from(','.repeat(16_384)), signal)).rejects.toThrow(
    '文件无法解析',
  )
  await expect(parseContextFile('pdf', Buffer.from('%PDF-'), signal)).rejects.toThrow(
    '文件无法解析',
  )
  await expect(
    parseContextFile('md', Buffer.from('x'), AbortSignal.abort(new Error('取消'))),
  ).rejects.toThrow('取消')
  // module:template
  expect(() => localParser(JSON.stringify({ python: 'python', script: 'parser.py' }))).toThrow(
    '解析器只允许绝对路径',
  )
  // endmodule
})

it('独立适配器可替换默认格式，服务复核正文、映射及摘要，异常不可透传原文', async () => {
  const body = '外部解析\n第二行'
  const bytes = Buffer.from('原件')
  const parser: ContextParser = {
    formats: ['txt'],
    parse: async () => ({
      body,
      sourceMap: {
        version: 1,
        parserVersion: 'external-v2',
        format: 'txt',
        reviewRequired: false,
        regions: [{ kind: 'text', firstLine: 1, lastLine: 2 }],
      },
    }),
  }
  const parsed = await parseContextFile('txt', bytes, signal, parser)
  expect(parsed.body).toBe(body)
  expect(parsed.sourceMap.parserVersion).toBe('external-v2')
  expect(parsed.sourceMap.reviewRequired).toBe(true)
  expect(parsed.sourceSha256).toBe(hash('sha256', bytes))
  await expect(
    parseContextFile('txt', bytes, signal, {
      ...parser,
      parse: async () => ({ ...parsed, body: '一行' }),
    }),
  ).rejects.toThrow('文件无法解析')
  await expect(
    parseContextFile('txt', bytes, signal, {
      ...parser,
      parse: async () => {
        throw new Error('内部路径 原件')
      },
    }),
  ).rejects.toThrow(/^文件无法解析，请核对格式、内容及解析器配置$/)
})

// module:template
it('启动阶段拒绝失效的绝对路径、错误的解释器和已取消的自检，不声明扩展格式', async () => {
  const script = fileURLToPath(new URL('./parser.py', import.meta.url))
  await Promise.all(
    [script + '.missing', execPath].map((python) =>
      expect(localParser(JSON.stringify({ python, script }))).rejects.toThrow('文件解析器自检失败'),
    ),
  )
  const aborted = AbortSignal.abort(new Error('取消自检'))
  await expect(localParser(JSON.stringify({ python: execPath, script }), aborted)).rejects.toThrow(
    '取消自检',
  )
})

it('拒绝旧解析协议，也逐件拒绝自检后返回的旧版 PDF 和 Word 映射', async () => {
  const child = await vi.importActual<{ spawn: typeof spawn }>('node:child_process')
  const config = JSON.stringify({ python: execPath, script: fileURLToPath(import.meta.url) })
  const formats = ['pdf', 'xlsx', 'png', 'jpeg', 'docx', 'pptx']
  // 仅替换子进程回执，这样未安装 Python 的环境也能检查版本交叉部署。
  function reply(value: unknown) {
    vi.mocked(spawn).mockImplementationOnce(() =>
      child.spawn(
        execPath,
        [
          '-e',
          "process.stdin.resume().on('end', () => process.stdout.write(process.argv[1]))",
          JSON.stringify(value),
        ],
        { env: {} },
      ),
    )
  }
  reply({ version: 2, formats })
  await expect(localParser(config)).rejects.toThrow('文件解析器自检失败')
  reply({ version: 3, formats })
  const parser = await localParser(config)
  const data = Buffer.from('原件')
  async function stale(format: 'docx' | 'pdf') {
    const region =
      format === 'pdf'
        ? { kind: 'page', page: 1, method: 'native', box: [0, 0, 1, 1] }
        : { kind: 'paragraph', paragraph: 1 }
    reply({
      body: '批准',
      sourceMap: {
        version: 1,
        format,
        parserVersion: 'local-' + format + '-v2',
        reviewRequired: false,
        regions: [{ ...region, firstLine: 1, lastLine: 1 }],
      },
    })
    await expect(parser.parse(format, data, signal)).rejects.toThrow('文件解析器版本不一致')
  }
  await stale('pdf')
  await stale('docx')
})
// endmodule
