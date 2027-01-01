import { spawn } from 'node:child_process'
import { hash } from 'node:crypto'
import { execPath } from 'node:process'
import { fileURLToPath } from 'node:url'

import { expect, it, vi } from 'vitest'

import { locationFor } from '@verluma/contract'

import { localParser, parseContextFile, type ContextParser } from './parse.ts'

const signal = new AbortController().signal

vi.mock(import('node:child_process'), { spy: true })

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

it('按实际 LF 定位多行 CSV，保留引号、空行、空列、前导零和单位', async () => {
  const body = '\uFEFF编号,说明,单位\r\n001,"前""项\r\n续项",元\r\n\n002,,件'
  const parsed = await parseContextFile('csv', Buffer.from(body), signal)
  expect(parsed.body).toBe(body)
  expect(parsed.sourceMap.regions).toMatchObject([
    { firstLine: 1, lastLine: 1, startRow: 1, endColumn: 3 },
    { firstLine: 2, lastLine: 3, startRow: 2, endColumn: 3 },
    { firstLine: 4, lastLine: 4, startRow: 3, endColumn: 1 },
    { firstLine: 5, lastLine: 5, startRow: 4, endColumn: 3 },
  ])
  const old = '编号,说明\r001,旧式记录\r'
  const converted = await parseContextFile('csv', Buffer.from(old), signal)
  expect(converted.sourceSha256).toBe(hash('sha256', old))
  expect(converted.body).toBe(old.replaceAll('\r', '\n'))
  expect(converted.sourceMap.regions).toHaveLength(2)
})

it('带引号的表格脚注也必须复核，列名中的备注字样不触发误判', async () => {
  const body = '备注名称,额度（元）\n甲,500\n"注：已扣减,未结算",'
  const parsed = await parseContextFile('csv', Buffer.from(body), signal)
  expect(locationFor(parsed.sourceMap, 1, 2)?.reviewRequired).toBe(false)
  expect(locationFor(parsed.sourceMap, 3, 3)).toMatchObject({
    reviewRequired: true,
    regions: [{ role: 'footnote', startRow: 3 }],
  })
})

it('CSV 的 UTF-8 多字节和引号跨传输块时仍能定位', async () => {
  const body = '编号,内容\nA,"' + '中文'.repeat(22_000) + '\n末"\nB,尾\n'
  const result = await parseContextFile('csv', Buffer.from(body), signal)
  expect(result.sourceMap.regions.at(-1)).toMatchObject({ firstLine: 4, startRow: 3, endColumn: 2 })
})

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
  expect(() => localParser(JSON.stringify({ python: 'python', script: 'parser.py' }))).toThrow(
    '解析器只允许绝对路径',
  )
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
