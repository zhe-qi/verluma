import { fileURLToPath } from 'node:url'

import { init } from 'excelize-wasm'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { buildStyledXlsx, parseSpreadsheetBuffer } from './spreadsheet.ts'

const encoder = new TextEncoder()

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** 构造仅含离散单元引用的稀疏工作簿（模拟恶意超大维度表） */
async function buildSparseXlsx(cellRef: string): Promise<Uint8Array> {
  const wasmPath = fileURLToPath(import.meta.resolve('excelize-wasm/excelize.wasm.gz'))
  const excelize = await init(wasmPath)
  const file = excelize.NewFile()
  file.SetSheetRow('Sheet1', 'A1', ['列A', '列B'])
  file.SetCellValue('Sheet1', cellRef, '稀疏值')
  const written = file.WriteToBuffer()
  if (written.error || !(written.buffer instanceof Uint8Array)) {
    throw new Error(`构造测试工作簿失败：${written.error ?? '未知错误'}`)
  }
  return written.buffer
}

/** 重新打开导出的工作簿，用于校验页眉页脚与工作簿属性 */
async function openWorkbook(buffer: Uint8Array) {
  const wasmPath = fileURLToPath(import.meta.resolve('excelize-wasm/excelize.wasm.gz'))
  const excelize = await init(wasmPath)
  return excelize.OpenReader(buffer)
}

const WATERMARK_FIXTURE = {
  traceCode: 'WM-ABCD2345',
  exportedAt: '2026-02-01T03:04:05.678Z',
  jobId: '0198f000-0000-7000-8000-000000000000',
  jobType: 'users',
} as const

/** 导出水印严禁回显任何用户 PII（姓名、手机号、邮箱等） */
const PII_FIXTURES = ['张三', '13800138000', 'zhangsan@verluma.dev'] as const

describe('infra/spreadsheet 导出水印', () => {
  it('watermark 写入页眉页脚、核心属性与自定义属性，且不含 PII', async () => {
    const buffer = await buildStyledXlsx({
      sheetName: 'users',
      headers: ['姓名', '手机号', '邮箱'],
      rows: [['张三', '13800138000', 'zhangsan@verluma.dev']],
      watermark: WATERMARK_FIXTURE,
    })

    const file = await openWorkbook(buffer)
    const { opts, error: headerError } = file.GetHeaderFooter('users')
    expect(headerError).toBeNull()
    expect(opts.DifferentOddEven).toBe(true)
    for (const text of [opts.OddHeader, opts.OddFooter, opts.EvenHeader, opts.EvenFooter]) {
      expect(text).toContain(WATERMARK_FIXTURE.traceCode)
      expect(text).toContain('2026-02-01 03:04:05Z')
    }

    const { props: docProps, error: docError } = file.GetDocProps()
    expect(docError).toBeNull()
    expect(docProps.Creator).toBe('Verluma')
    expect(docProps.Identifier).toBe(WATERMARK_FIXTURE.traceCode)
    expect(docProps.Keywords).toContain(WATERMARK_FIXTURE.traceCode)
    expect(docProps.Description).toContain(WATERMARK_FIXTURE.traceCode)
    expect(docProps.Description).toContain('2026-02-01 03:04:05Z')

    const { props: customProps, error: customError } = file.GetCustomProps()
    expect(customError).toBeNull()
    expect(Object.fromEntries(customProps.map((prop) => [prop.Name, prop.Value]))).toEqual({
      VerlumaTraceCode: WATERMARK_FIXTURE.traceCode,
      VerlumaExportedAt: '2026-02-01 03:04:05Z',
      VerlumaJobId: WATERMARK_FIXTURE.jobId,
      VerlumaJobType: WATERMARK_FIXTURE.jobType,
    })

    const serialized = JSON.stringify([opts, docProps, customProps])
    for (const pii of PII_FIXTURES) {
      expect(serialized).not.toContain(pii)
    }
  })

  it('带水印的 xlsx 仍可无损回读表头与数据行（水印不污染任何单元格）', async () => {
    const buffer = await buildStyledXlsx({
      sheetName: 'users',
      headers: ['姓名', '手机号', '备注'],
      rows: [
        ['张三', '13800138000', '=SUM(A1)'],
        ['李四', '13900139000', ''],
      ],
      watermark: WATERMARK_FIXTURE,
    })

    const parsed = await parseSpreadsheetBuffer({
      buffer,
      filename: 'users-export.xlsx',
      mimeType: XLSX_MIME,
    })
    expect(parsed.headers).toEqual(['姓名', '手机号', '备注'])
    expect(parsed.rows).toEqual([
      ['张三', '13800138000', "'=SUM(A1)"],
      ['李四', '13900139000', ''],
    ])
  })

  it('追踪码中的 `&` 被转义为 `&&`，无法注入额外页眉页脚指令', async () => {
    const buffer = await buildStyledXlsx({
      headers: ['列A'],
      rows: [['值']],
      watermark: { ...WATERMARK_FIXTURE, traceCode: 'WM-&LX&"Arial"' },
    })
    const file = await openWorkbook(buffer)
    const { opts } = file.GetHeaderFooter('Sheet1')
    expect(opts.OddHeader).toContain('WM-&&LX&&"Arial"')
    // 未被转义的原始追踪码不得出现，否则 `&L` 会被 Excel 当作左对齐指令解析
    expect(opts.OddHeader).not.toContain('WM-&LX')
  })
})

describe('infra/spreadsheet（excelize-wasm xlsx 与 RFC 4180 CSV 适配）', () => {
  it('buildStyledXlsx -> parseSpreadsheetBuffer 往返保留中文、长数字、特殊字符与空单元格', async () => {
    const buffer = await buildStyledXlsx({
      sheetName: '导入数据',
      headers: ['姓名', '身份证号', '手机号', '备注'],
      rows: [
        ['张三', '110101199001011234', '13800138000', '<>&"\''],
        ['=SUM(A1)', '', '', null],
        ['  +1', undefined, true, 42],
      ],
    })

    expect(buffer[0]).toBe(0x50)
    expect(buffer[1]).toBe(0x4b)
    expect(buffer[2]).toBe(0x03)
    expect(buffer[3]).toBe(0x04)

    const parsed = await parseSpreadsheetBuffer({
      buffer,
      filename: 'data.xlsx',
      mimeType: XLSX_MIME,
    })

    expect(parsed.headers).toEqual(['姓名', '身份证号', '手机号', '备注'])
    expect(parsed.rows[0]).toEqual(['张三', '110101199001011234', '13800138000', '<>&"\''])
    // 18 位身份证号与手机号必须保持原样文本，禁止变成科学计数法
    expect(parsed.rows[0]?.[1]).toBe('110101199001011234')
    expect(parsed.rows[0]?.[2]).toBe('13800138000')
    // 公式注入被单引号中和，空值落为空字符串，布尔与数字转文本
    expect(parsed.rows[1]).toEqual(["'=SUM(A1)", '', '', ''])
    expect(parsed.rows[2]).toEqual(["'  +1", '', 'TRUE', '42'])
  })

  it('列宽自适应包含 CJK 字符且被限制在 12-48 之间', async () => {
    const buffer = await buildStyledXlsx({
      headers: ['短', '数据', '很长'.repeat(15)],
      rows: [['a', '中𠮷'.repeat(4), '']],
    })
    const sheet = strFromU8(unzipSync(buffer)['xl/worksheets/sheet1.xml']!)
    const widths = Array.from(sheet.matchAll(/<col\b[^>]*\bwidth="([^"]+)"/g), (match) =>
      Number(match[1]),
    )
    expect(widths).toEqual([12, 18, 48])
  })

  it('CSV 解析支持 UTF-8 BOM、引号逗号、转义引号与 CRLF/LF 混合换行', async () => {
    const csv = '\uFEFF姓名,备注\r\n"张三,李四","他说""你好"""\r\n王五,"多行\n内容"\r\n\r\n'
    const parsed = await parseSpreadsheetBuffer({
      buffer: encoder.encode(csv),
      filename: 'data.csv',
      mimeType: 'text/csv',
    })

    expect(parsed.headers).toEqual(['姓名', '备注'])
    expect(parsed.rows).toEqual([
      ['张三,李四', '他说"你好"'],
      ['王五', '多行\n内容'],
    ])
  })

  it('CSV 仅用扩展名也能识别，并跳过末尾空行', async () => {
    const parsed = await parseSpreadsheetBuffer({
      buffer: encoder.encode('a,b\n1,2\n,\n'),
      filename: 'plain.CSV',
    })
    expect(parsed.headers).toEqual(['a', 'b'])
    expect(parsed.rows).toEqual([['1', '2']])
  })

  it('无法识别的格式抛出统一的 422 应用错误', async () => {
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('hello'),
        filename: 'data.txt',
        mimeType: 'application/octet-stream',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('损坏的 .xlsx 缓冲区抛出 422 应用错误，且含非法字符的工作表名会被清洗后正常往返', async () => {
    await expect(
      parseSpreadsheetBuffer({
        buffer: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]),
        filename: 'broken.xlsx',
        mimeType: XLSX_MIME,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })

    const emptyDataBuffer = await buildStyledXlsx({
      sheetName: '导出/2026:Q1*?[模板]',
      headers: ['列A', '列B'],
      rows: [],
    })
    const parsed = await parseSpreadsheetBuffer({
      buffer: emptyDataBuffer,
      filename: 'empty-rows.xlsx',
    })
    expect(parsed.headers).toEqual(['列A', '列B'])
    expect(parsed.rows).toEqual([])
  })

  it('超宽 CSV 在循环内立即以 422 拒绝，避免补齐空单元格时 OOM', async () => {
    const wideHeader = Array.from({ length: 300 }, (_, index) => `c${index}`).join(',')
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode(`${wideHeader}\n${'1,'.repeat(299)}1\n`),
        filename: 'wide.csv',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('超出 maxRows / maxCells 上限的 CSV 以 422 拒绝', async () => {
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b\n1,2\n3,4\n5,6\n'),
        filename: 'rows.csv',
        maxRows: 2,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })

    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b,c\n1,2,3\n4,5,6\n'),
        filename: 'cells.csv',
        maxCells: 5,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('超出字节上限的缓冲区在入口即以 422 拒绝', async () => {
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b\n1,2\n'),
        filename: 'big.csv',
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('非 UTF-8（GBK 字节）CSV 以 422 拒绝，不静默解码为乱码', async () => {
    // GBK 编码的“你好”字节序列不是合法 UTF-8，严格解码必须失败
    await expect(
      parseSpreadsheetBuffer({
        buffer: new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x62, 0x0a]),
        filename: 'gbk.csv',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('未闭合引号与字段中途裸引号的 CSV 以 422 拒绝', async () => {
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b\n"未闭合,2\n'),
        filename: 'unclosed.csv',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('未闭合'),
    })

    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b\nfoo"bar,baz\n'),
        filename: 'mid-quote.csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('含 NUL 的伪文本 CSV 以 422 拒绝，防止二进制内容伪装成 CSV', async () => {
    // 合法 UTF-8 但含 NUL 控制字节：文本解码不会失败，必须靠控制字节校验拦截
    const binaryLike = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0x31, 0x00, 0x32, 0x0a])
    await expect(
      parseSpreadsheetBuffer({
        buffer: binaryLike,
        filename: 'nul.csv',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('非法二进制字节'),
    })
  })

  it('xlsx 稀疏超大行在 GetRows 展开前即以 422 拒绝，避免按最大行分配巨量数组', async () => {
    const buffer = await buildSparseXlsx('A100')
    await expect(
      parseSpreadsheetBuffer({
        buffer,
        filename: 'sparse-rows.xlsx',
        maxRows: 50,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('数据行数'),
    })
  })

  it('xlsx 超宽列与超单元格上限均在展开前以 422 拒绝', async () => {
    const wideBuffer = await buildSparseXlsx('ZZ100')
    await expect(
      parseSpreadsheetBuffer({
        buffer: wideBuffer,
        filename: 'sparse-columns.xlsx',
        maxColumns: 10,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('列数'),
    })

    const tallBuffer = await buildSparseXlsx('A100')
    await expect(
      parseSpreadsheetBuffer({
        buffer: tallBuffer,
        filename: 'sparse-cells.xlsx',
        maxCells: 50,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('单元格总数'),
    })
  })

  it('非 XML 扩展名的工作表关系目标按结构校验坐标与关系完整性', async () => {
    const source = unzipSync(await buildSparseXlsx('A2'))
    const relationships = source['xl/_rels/workbook.xml.rels']!
    source['xl/_rels/workbook.xml.rels'] = strToU8(
      strFromU8(relationships).replaceAll('sheet1.xml', 'sheet1.part'),
    )
    delete source['xl/worksheets/sheet1.xml']
    source['xl/worksheets/sheet1.part'] = strToU8(
      '<?xml version="1.0"?>' +
        ' '.repeat(1500) +
        "<w:worksheet xmlns:w='http://schemas.openxmlformats.org/spreadsheetml/2006/main'>" +
        "<w:sheetData><w:row r = '8'><w:c r='A8'/></w:row></w:sheetData></w:worksheet>",
    )
    await expect(
      parseSpreadsheetBuffer({
        buffer: zipSync(source, { level: 0 }),
        filename: 'relocated.xlsx',
        maxRows: 5,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      message: expect.stringContaining('数据行数'),
    })

    source['xl/worksheets/sheet1.part'] = strToU8('无法解析的工作表部件')
    await expect(
      parseSpreadsheetBuffer({
        buffer: zipSync(source),
        filename: 'relocated-invalid.xlsx',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      message: expect.stringContaining('工作表关系'),
    })
  })

  it.each([
    ['显式维度', "<dimension ref = 'A1:A8'/>", '数据行数'],
    ['无坐标的物理行', '<sheetData>' + '<row/>'.repeat(8) + '</sheetData>', '数据行数'],
    [
      '重复坐标的物理列',
      "<sheetData><row><c r='A1'/><c r='A1'/><c r='A1'/></row></sheetData>",
      '列数',
    ],
  ])('展开前校验 %s', async (_name, body, message) => {
    const xml = '<worksheet>' + body + '</worksheet>'
    await expect(
      parseSpreadsheetBuffer({
        buffer: zipSync({ 'xl/worksheets/sheet1.xml': strToU8(xml) }),
        filename: 'bounded.xlsx',
        maxRows: 5,
        maxColumns: 2,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      message: expect.stringContaining(message),
    })
  })

  it('默认上限下拒绝超宽稀疏列（XFD 维度）', async () => {
    const buffer = await buildSparseXlsx('XFD5')
    await expect(
      parseSpreadsheetBuffer({
        buffer,
        filename: 'sparse-wide.xlsx',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('列数'),
    })
  })

  it('高压缩比 xlsx 压缩炸弹在解压字节超限时以 422 拒绝', async () => {
    // 21 MiB 重复文本压缩后仅数十 KB，解压时必然触碰 20 MiB 单表上限
    const bombXml = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${'A'.repeat(
      21 * 1024 * 1024,
    )}</t></is></c></row></sheetData></worksheet>`
    const bombBuffer = zipSync({ 'xl/worksheets/sheet1.xml': strToU8(bombXml) })
    expect(bombBuffer.byteLength).toBeLessThan(20 * 1024 * 1024)

    await expect(
      parseSpreadsheetBuffer({
        buffer: bombBuffer,
        filename: 'bomb.xlsx',
        mimeType: XLSX_MIME,
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('压缩炸弹'),
    })
  })

  it('流式分块解压不损坏正常 xlsx（多块 ZIP 解析）', async () => {
    const rows = Array.from({ length: 200 }, (_, index) => [
      `第${index}行`,
      `描述-${index}-${'x'.repeat(40)}`,
    ])
    const buffer = await buildStyledXlsx({ headers: ['序号', '描述'], rows })
    // 触发内部 1 KiB 分块推送，覆盖跨块解压路径
    expect(buffer.byteLength).toBeGreaterThan(1024)

    const parsed = await parseSpreadsheetBuffer({ buffer, filename: 'chunked.xlsx' })
    expect(parsed.headers).toEqual(['序号', '描述'])
    expect(parsed.rows).toHaveLength(200)
    expect(parsed.rows[199]).toEqual(['第199行', `描述-199-${'x'.repeat(40)}`])
  })
})
