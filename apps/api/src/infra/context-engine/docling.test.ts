import { hash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'

import { expect, it, vi } from 'vitest'

import { convertDocument, inspect, media, type Format } from './docling-document.ts'
import { samples } from './docling-samples.ts'
import { doclingParser } from './docling.ts'
import { parseContextFile } from './parse.ts'

const config = {
  url: 'http://127.0.0.1:5001',
  version: 'serve1-model2-zh',
  timeoutMs: 2000,
  concurrency: 2,
  formats: ['pdf', 'docx', 'pptx', 'png', 'jpeg'],
}
const signal = new AbortController().signal

it.each([
  { version: '' },
  { formats: [] },
  { formats: ['txt', 'md', 'csv', 'xlsx'] },
  { url: 'file:///tmp' },
  { url: 'http://user:secret@localhost' },
])('未锁定版本、未验收或无效的配置不探测、不上传 %#', async (options) => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('意外请求'))
  const parser = doclingParser({ ...config, ...options })
  expect(parser.formats).toEqual([])
  expect(await parser.refresh!(signal)).toEqual([])
  await expect(parser.parse('csv', Buffer.from('a,b'), signal)).rejects.toThrow(
    '文档格式或大小无效',
  )
  expect(fetch).not.toHaveBeenCalled()
})

function fixture(format: Format, bytes = samples[format]) {
  const names = {
    png: ['中文测试'],
    jpeg: ['中文测试'],
    pdf: [bytes.equals(samples.pdf) ? 'VERLUMA 7429' : '中文测试'],
    docx: ['文档测试'],
    pptx: ['演示甲', '演示乙'],
  }
  const pages = format === 'docx' ? 0 : format === 'pptx' ? 2 : 1
  const parent = { $ref: '#/body' }
  const texts = names[format].map((text, i) => ({
    self_ref: '#/texts/' + i,
    parent,
    children: [],
    label: 'text',
    text,
    prov: pages
      ? [
          {
            page_no: i + 1,
            charspan: [0, text.length],
            bbox: { l: 100, t: 112, r: 300, b: 64, coord_origin: 'BOTTOMLEFT' },
          },
        ]
      : [],
  }))
  const tables =
    format === 'docx'
      ? [
          {
            self_ref: '#/tables/0',
            parent,
            children: [],
            label: 'table',
            prov: [],
            data: {
              num_rows: 2,
              num_cols: 2,
              table_cells: ['编号', '名称', '甲', '示例'].map((text, i) => ({
                text,
                start_row_offset_idx: i >> 1,
                end_row_offset_idx: (i >> 1) + 1,
                start_col_offset_idx: i % 2,
                end_col_offset_idx: (i % 2) + 1,
              })),
            },
          },
        ]
      : []
  return {
    schema_name: 'DoclingDocument',
    version: '1.7.0',
    origin: {
      mimetype: media[format],
      binary_hash: hash('sha256', bytes, 'buffer').readBigUInt64BE(24).toString(),
    },
    pages: Object.fromEntries(
      Array.from({ length: pages }, (_, i) => [
        String(i + 1),
        { page_no: i + 1, size: { width: 400, height: 160 } },
      ]),
    ),
    body: {
      self_ref: '#/body',
      children: [...texts, ...tables].map((item) => ({ $ref: item.self_ref })),
    },
    groups: [] as { self_ref: string; parent: { $ref: string }; children: { $ref: string }[] }[],
    texts,
    tables,
  }
}

function json(doc: ReturnType<typeof fixture>, status = 'success') {
  return JSON.stringify({ status, errors: [], document: { json_content: doc } }).replace(
    /"binary_hash":"(\d+)"/u,
    '"binary_hash":$1',
  )
}

async function respond(form: FormData) {
  const file = form.get('files') as File
  const format = file.name.slice(6) as Format
  return json(fixture(format, Buffer.from(await file.arrayBuffer())))
}

it('用原生 HTTP 上传固定文件并按格式探测，扫描 PDF 与原生 PDF 分开验证', async () => {
  const calls: { path?: string; key?: string | string[]; method?: string; form: FormData }[] = []
  await using server = createServer((req, res) => {
    void (async () => {
      const form = await new Response(new Uint8Array(await buffer(req)), {
        headers: { 'content-type': req.headers['content-type']! },
      }).formData()
      calls.push({ path: req.url, method: req.method, key: req.headers['x-api-key'], form })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(await respond(form))
    })()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('服务端口不可用')
  }
  const parser = doclingParser({
    ...config,
    url: 'http://127.0.0.1:' + address.port + '/api/',
    key: 'sample',
    formats: [...config.formats, 'xlsx', 'csv', 'md', 'txt'],
  })
  expect(parser.formats).toEqual([])
  const [a, b] = await Promise.all([parser.refresh!(signal), parser.refresh!(signal)])
  expect(a.toSorted()).toEqual(config.formats.toSorted())
  expect(b).toEqual(a)
  expect(calls).toHaveLength(6)
  for (const { path, method, key, form } of calls) {
    expect({ path, method, key }).toEqual({
      path: '/api/v1/convert/file',
      method: 'POST',
      key: 'sample',
    })
    expect(form.get('to_formats')).toBe('json')
    expect(form.get('abort_on_error')).toBe('true')
    expect(form.getAll('files')).toHaveLength(1)
    expect(form.has('http_sources')).toBe(false)
    expect(form.has('sources')).toBe(false)
    expect(form.get('ocr_lang')).toBe(form.get('do_ocr') === 'true' ? 'zh-Hans' : null)
  }
  expect(
    calls.filter((c) => c.form.get('from_formats') === 'pdf').map((c) => c.form.get('do_ocr')),
  ).toEqual(['false', 'true'])
  const word = await parser.parse('docx', samples.docx, signal)
  expect(word.sourceMap.regions).toMatchObject([
    { paragraph: 2 },
    { paragraph: 3, tableRow: 1 },
    { paragraph: 3, tableRow: 2 },
  ])
  const slides = await parser.parse('pptx', samples.pptx, signal)
  expect(slides.sourceMap.regions).toMatchObject([
    { slide: 1, shape: 11 },
    { slide: 2, shape: 12 },
  ])
  const image = await parser.parse('png', samples.png, signal)
  expect(image.sourceMap).toMatchObject({
    parserVersion: 'docling-v1-' + config.version,
    reviewRequired: true,
    regions: [{ method: 'ocr', page: 1, box: [0.25, 0.3, 0.75, 0.6] }],
  })
  const native = await parseContextFile('pdf', samples.pdf, signal, parser)
  expect(native.sourceSha256).toBe(hash('sha256', samples.pdf))
  expect(native.sourceMap.regions[0]).toMatchObject({ method: 'native' })
  const scan = await parseContextFile('pdf', samples.scan, signal, parser)
  expect(scan.sourceMap).toMatchObject({ reviewRequired: true, regions: [{ method: 'ocr' }] })
  expect(calls).toHaveLength(11)
})

const reply = (body: string) =>
  new Response(body, { headers: { 'Content-Type': 'application/json' } })
const serve = async (_url: unknown, init?: RequestInit) =>
  reply(await respond(init!.body as FormData))

it('成功和失败分别过期，仅重试失效格式，OCR 不过则关闭 PDF', async () => {
  using now = vi.spyOn(performance, 'now').mockReturnValue(0)
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const form = init!.body as FormData
    if (form.get('from_formats') === 'pdf' && form.get('do_ocr') === 'true') {
      return reply((await respond(form)).replace('中文测试', '错误识别'))
    }
    return serve(url, init)
  })
  const parser = doclingParser({ ...config, formats: ['png', 'pdf'] })
  expect(await parser.refresh!(signal)).toEqual(['png'])
  await expect(parser.parse('pdf', samples.pdf, signal)).rejects.toThrow('暂不可用')
  expect(fetch).toHaveBeenCalledTimes(3)
  now.mockReturnValue(10_001)
  fetch.mockImplementation(serve)
  expect(await parser.refresh!(signal)).toEqual(['pdf', 'png'])
  expect(fetch).toHaveBeenCalledTimes(5)
  now.mockReturnValue(60_001)
  expect(parser.formats).toEqual(['pdf'])
  expect(await parser.refresh!(signal)).toEqual(['pdf', 'png'])
  expect(fetch).toHaveBeenCalledTimes(6)
  fetch.mockRejectedValueOnce(new Error('敏感内容'))
  await expect(parser.parse('png', samples.png, signal)).rejects.toThrow(
    /^文档转换失败，请核对原件和服务状态$/u,
  )
  expect(parser.formats).toEqual(['pdf'])
  expect(await parser.refresh!(signal)).toEqual(['pdf', 'png'])
})

it('单个等待方取消不终止其他探测，上传超并发直接拒绝，取消后归还名额', async () => {
  const gate = Promise.withResolvers<void>()
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    await gate.promise
    init?.signal?.throwIfAborted()
    return serve(url, init)
  })
  const parser = doclingParser({ ...config, formats: ['png'], concurrency: 1 })
  const cancel = new AbortController()
  const pending = parser.refresh!(cancel.signal)
  const other = parser.refresh!(signal)
  cancel.abort(new Error('已取消'))
  await expect(pending).rejects.toThrow('已取消')
  gate.resolve()
  expect(await other).toEqual(['png'])
  expect(fetch).toHaveBeenCalledTimes(1)
  const upload = new AbortController()
  const active = parser.parse('png', samples.png, upload.signal)
  upload.abort(new Error('已取消'))
  await Promise.all([
    expect(parser.parse('png', samples.png, signal)).rejects.toThrow('忙'),
    expect(active).rejects.toThrow('已取消'),
  ])
  expect((await parser.parse('png', samples.png, signal)).body).toBe('中文测试')
})

it('对超时、过大响应、非 JSON 和未完成任务均关闭能力', async () => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true })
      }),
  )
  const opts = { ...config, formats: ['png'], timeoutMs: 40 }
  expect(await doclingParser(opts).refresh!(signal)).toEqual([])
  fetch
    .mockResolvedValueOnce(
      new Response('', {
        headers: {
          'content-type': 'application/json',
          'content-length': String(32 * 1024 * 1024 + 1),
        },
      }),
    )
    .mockResolvedValueOnce(new Response('not-json'))
    .mockResolvedValueOnce(reply(json(fixture('png'), 'partial_success')))
  expect(
    await Promise.all(Array.from({ length: 3 }, () => doclingParser(opts).refresh!(signal))),
  ).toEqual([[], [], []])
})

it('按嵌套引用而非数组顺序输出，多行内容与两种坐标原点连续对应', () => {
  const doc = fixture('png')
  const second = structuredClone(doc.texts[0]!)
  second.self_ref = '#/texts/1'
  second.text = '甲\n乙'
  second.prov[0]!.charspan = [0, 3]
  second.prov[0]!.bbox = { l: 0, t: 0, r: 200, b: 40, coord_origin: 'TOPLEFT' }
  second.parent = { $ref: '#/groups/0' }
  doc.texts.push(second)
  doc.groups.push({
    self_ref: '#/groups/0',
    parent: { $ref: '#/body' },
    children: [{ $ref: second.self_ref }],
  })
  doc.body.children.unshift({ $ref: '#/groups/0' })
  const result = convertDocument(json(doc), inspect('png', samples.png), config.version, true)
  expect(result.body).toBe('甲\n乙\n中文测试')
  expect(result.sourceMap.regions).toMatchObject([
    { firstLine: 1, lastLine: 2, box: [0, 0, 0.5, 0.25] },
    { firstLine: 3, lastLine: 3, box: [0.25, 0.3, 0.75, 0.6] },
  ])
})

it.each([
  ['重复节点', (d) => d.body.children.push(d.body.children[0]!)],
  [
    '悬空节点',
    (d) => {
      d.body.children[0]!.$ref = '#/texts/1'
    },
  ],
  ['遗漏节点', (d) => d.body.children.pop()],
  [
    '原件错配',
    (d) => {
      d.origin.binary_hash = (BigInt(d.origin.binary_hash) + 1n).toString()
    },
  ],
  [
    '空正文',
    (d) => {
      d.texts[0]!.text = '    '
    },
  ],
  ['跨页定位', (d) => d.texts[0]!.prov.push(d.texts[0]!.prov[0]!)],
  [
    '缺少页面',
    (d) => {
      d.pages = {}
    },
  ],
  [
    '矩形越界',
    (d) => {
      d.texts[0]!.prov[0]!.bbox.l = -1
    },
  ],
  [
    '字符范围截断',
    (d) => {
      d.texts[0]!.prov[0]!.charspan = [0, 1]
    },
  ],
] satisfies [string, (d: ReturnType<typeof fixture>) => void][])('拒绝%s', (_name, change) => {
  const doc = fixture('pdf')
  change(doc)
  expect(() =>
    convertDocument(json(doc), inspect('pdf', samples.pdf), config.version, true),
  ).toThrow(Error)
})

it('原件预检拒绝伪装内容、超限图片、页数不符与损坏压缩包', () => {
  const png = Buffer.from(samples.png)
  png.writeUInt32BE(12001, 16)
  const pdf = Buffer.from(samples.pdf.toString('latin1').replace('/Count 1', '/Count 2'), 'latin1')
  const docx = Buffer.from(samples.docx)
  docx[70] = docx[70]! ^ 1
  expect(() => inspect('png', png)).toThrow('文档内容或原件定位不完整')
  expect(() => inspect('jpeg', samples.png)).toThrow('文档内容或原件定位不完整')
  expect(() => inspect('pdf', pdf)).toThrow('文档内容或原件定位不完整')
  expect(() => inspect('docx', docx)).toThrow(Error)
  const word = fixture('docx')
  word.tables[0]!.data.table_cells[1]!.text = '别的内容'
  expect(() =>
    convertDocument(json(word), inspect('docx', samples.docx), config.version, false),
  ).toThrow('无法核对 Office 原件位置')
  const ppt = fixture('pptx')
  ppt.texts[0]!.prov[0]!.page_no = 2
  expect(() =>
    convertDocument(json(ppt), inspect('pptx', samples.pptx), config.version, false),
  ).toThrow('无法核对 Office 原件位置')
})

it('兼容标准图片模型的 PDF 来源标记，仍须核对原图比例和摘要', () => {
  const doc = fixture('jpeg')
  doc.origin.mimetype = 'application/pdf'
  const original = inspect('jpeg', samples.jpeg)
  expect(convertDocument(json(doc), original, config.version, true).body).toBe('中文测试')
  doc.pages['1']!.size.width = 80
  expect(() => convertDocument(json(doc), original, config.version, true)).toThrow(
    '文档内容或原件定位不完整',
  )
})

it('不跟随重定向、拒绝异常探测坐标和过期配置实例的缓存', async () => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(serve)
  const opts = { ...config, formats: ['png'] }
  expect(await doclingParser(opts).refresh!(signal)).toEqual(['png'])
  expect(fetch.mock.calls[0]![1]?.redirect).toBe('error')
  const doc = fixture('png')
  doc.texts[0]!.prov[0]!.bbox.l = 199
  fetch.mockResolvedValueOnce(reply(json(doc)))
  const next = doclingParser({ ...opts, version: 'serve1-model3-zh' })
  expect(await next.refresh!(signal)).toEqual([])
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('同一份原件转换缺页或部分成功时不交付，原件格式预检失败不影响已验收能力', async () => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(serve)
  const parser = doclingParser({ ...config, formats: ['pptx', 'png'] })
  await parser.refresh!(signal)
  await expect(parser.parse('png', samples.jpeg, signal)).rejects.toThrow('无法核对原件')
  expect(parser.formats).toContain('png')
  expect(fetch).toHaveBeenCalledTimes(2)
  const doc = fixture('pptx')
  delete doc.pages['2']
  doc.texts.pop()
  doc.body.children.pop()
  fetch.mockResolvedValueOnce(reply(json(doc)))
  await expect(parseContextFile('pptx', samples.pptx, signal, parser)).rejects.toThrow(
    '文件无法解析',
  )
  expect(parser.formats).toEqual(['png'])
  fetch.mockResolvedValueOnce(reply(json(fixture('png'), 'partial_success')))
  await expect(parseContextFile('png', samples.png, signal, parser)).rejects.toThrow('文件无法解析')
  expect(parser.formats).toEqual([])
})

it('并发按格式刷新合并待测清单，单并发也不丢失后到的格式', async () => {
  using fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(serve)
  const parser = doclingParser({ ...config, concurrency: 1 })
  await Promise.all([
    parser.refresh!(signal, 'png'),
    parser.refresh!(signal, 'jpeg'),
    parser.refresh!(signal, 'png'),
  ])
  expect(parser.formats).toEqual(['png', 'jpeg'])
  expect(fetch).toHaveBeenCalledTimes(2)
})
