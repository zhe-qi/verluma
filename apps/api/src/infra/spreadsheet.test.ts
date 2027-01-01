import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'

import { Effect, Layer, ManagedRuntime } from 'effect'
import * as fc from 'fast-check'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPgliteTestHarness } from '#testing/pglite-harness'
import { storageLayerStub } from '#testing/stubs/storage.stub'

import { StorageService } from './storage.layer.ts'
import { CsvService } from './table-capabilities.ts'
import { transferPolicy } from './transfer-policy.ts'
import { readSpreadsheet, spreadsheetTemplate, writePagedSpreadsheet } from './transfer-sheet.ts'

const dbLayer = Layer.unwrap(
  Effect.acquireRelease(
    Effect.promise(() => createPgliteTestHarness()),
    (h) => Effect.promise(() => h.close()),
  ).pipe(Effect.map((h) => h.dbLayer)),
)
const runtime = ManagedRuntime.make(Layer.mergeAll(storageLayerStub(), CsvService.layer, dbLayer))
beforeAll(async () => {
  await runtime.context()
})
afterAll(() => runtime.dispose())
const encoder = new TextEncoder()
const sheetPath = 'xl/worksheets/sheet1.xml'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
function centralDirectory(zip: Buffer) {
  return zip.readUInt32LE(zip.length - 22 + 16)
}

/** 仅用 8 行模拟稀疏表。让首个 stored 条目的数据覆盖后两个本地头，中央目录仍单独引用它们。 */
async function overlappingWorkbook() {
  const parts = unzipSync(await buildWorkbook(1))
  const rels = 'xl/_rels/workbook.xml.rels'
  const sheet = strToU8(
    '<worksheet><sheetData><row r="8"><c r="A8"><v>1</v></c></row></sheetData></worksheet>',
  )
  const relationships = parts[rels]!
  delete parts[sheetPath]
  delete parts[rels]
  const zip = Buffer.from(
    zipSync(
      {
        'pad.bin': new Uint8Array([0]),
        [sheetPath]: sheet,
        [rels]: relationships,
        ...parts,
      },
      { level: 0 },
    ),
  )
  const start = 30 + 'pad.bin'.length
  const size = 1 + 30 + sheetPath.length + sheet.length + 30 + rels.length + relationships.length
  const checksum = crc32(zip.subarray(start, start + size))
  for (const offset of [14, centralDirectory(zip) + 16]) {
    zip.writeUInt32LE(checksum, offset)
    zip.writeUInt32LE(size, offset + 4)
    zip.writeUInt32LE(size, offset + 8)
  }
  return zip
}

function columnWidths(buffer: Uint8Array) {
  const sheet = strFromU8(unzipSync(buffer)[sheetPath]!)
  return Array.from(sheet.matchAll(/<col\b[^>]*>/gu), ([tag]) => ({
    index: Number(/\bmin="(\d+)"/u.exec(tag)?.[1]),
    width: Number(/\bwidth="([^"]+)"/u.exec(tag)?.[1]),
  }))
    .sort((a, b) => a.index - b.index)
    .map((column) => column.width)
}

function encodeFixture({
  headers,
  rows,
  sheetName = '测试',
  count = 1,
  format = 'xlsx',
}: {
  headers: string[]
  rows: string[][]
  sheetName?: string
  count?: number
  format?: 'xlsx' | 'csv'
}) {
  return runtime.runPromise(
    Effect.gen(function* () {
      const policy = yield* transferPolicy('imports')
      return yield* spreadsheetTemplate({
        format,
        policy: { ...policy, maxSheets: Math.max(count, policy.maxSheets) },
        sheets: Array.from({ length: count }, (_, index) => ({
          name: count === 1 ? sheetName : 'Sheet' + (index + 1),
          headers,
          rows,
        })),
      })
    }),
  )
}
function decodeFixture({
  buffer,
  filename,
  mimeType,
  includeRowNumbers,
  maxBytes,
  maxColumns,
  maxCells,
  maxRows,
}: {
  buffer: Uint8Array
  filename: string
  mimeType?: string
  includeRowNumbers?: boolean
  maxBytes?: number
  maxColumns?: number
  maxCells?: number
  maxRows?: number
}) {
  return runtime.runPromise(
    Effect.gen(function* () {
      const policy = yield* transferPolicy('imports')
      const storage = yield* StorageService
      const source = yield* storage.putObject({
        body: buffer,
        mimeType: mimeType ?? 'application/octet-stream',
      })
      let headers: readonly string[] = []
      const rows: (readonly string[])[] = []
      const rowNumbers: number[] = []
      yield* readSpreadsheet(
        {
          ...source,
          versionId: source.versionId ?? null,
          checksumSha256: createHash('sha256').update(buffer).digest('hex'),
          format: filename.toLowerCase().endsWith('.csv') ? 'csv' : 'xlsx',
          policy: {
            ...policy,
            maxRows,
            maxInputBytes: maxBytes ?? policy.maxInputBytes,
            maxColumns: maxColumns ?? policy.maxColumns,
            maxCells: maxCells ?? policy.maxCells,
            maxUnzipBytes: 20 * 1024 * 1024,
          },
        },
        (batch) =>
          Effect.sync(() => {
            headers = batch.headers
            for (const row of batch.rows) {
              rows.push(row.fields)
              rowNumbers.push(row.line)
            }
          }),
      )
      return { headers, rows, ...(includeRowNumbers ? { rowNumbers } : {}) }
    }),
  )
}
function buildWorkbook(count: number) {
  return encodeFixture({
    count,
    headers: ['甲', '乙'],
    rows: [
      ['1', '2'],
      ['3', '4'],
    ],
  })
}
async function buildSparseXlsx(cellRef: string) {
  const parts = unzipSync(await buildWorkbook(1))
  const number = cellRef.replace(/\D/g, '')
  parts[sheetPath] = strToU8(
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c></row><row r="' +
      number +
      '"><c r="' +
      cellRef +
      '"><v>3</v></c></row></sheetData></worksheet>',
  )
  return zipSync(parts)
}

describe('流式表格适配', () => {
  it('XLSX 往返保留中文、长数字、特殊字符与空单元格', async () => {
    const buffer = await encodeFixture({
      sheetName: '导入数据',
      headers: ['姓名', '身份证号', '手机号', '备注'],
      rows: [
        ['张三', '110101199001011234', '13800138000', '<>&"\''],
        ['=SUM(A1)', '', '', ''],
        ['  +1', '', 'TRUE', '42'],
      ],
    })

    expect(buffer[0]).toBe(0x50)
    expect(buffer[1]).toBe(0x4b)
    expect(buffer[2]).toBe(0x03)
    expect(buffer[3]).toBe(0x04)

    const parsed = await decodeFixture({
      buffer,
      filename: 'data.xlsx',
      mimeType: XLSX_MIME,
    })

    expect(parsed.headers).toEqual(['姓名', '身份证号', '手机号', '备注'])
    expect(parsed.rows[0]).toEqual(['张三', '110101199001011234', '13800138000', '<>&"\''])
    // 18 位身份证号与手机号必须保持原样文本，禁止变成科学计数法
    expect(parsed.rows[0]?.[1]).toBe('110101199001011234')
    expect(parsed.rows[0]?.[2]).toBe('13800138000')
    expect(strFromU8(unzipSync(buffer)[sheetPath]!)).not.toMatch(/<f[ >]/u)
    expect(parsed.rows[1]).toEqual(['=SUM(A1)', '', '', ''])
    expect(parsed.rows[2]).toEqual(['  +1', '', 'TRUE', '42'])
  })

  it('列宽自适应包含 CJK 字符且被限制在 12-48 之间', async () => {
    const buffer = await encodeFixture({
      headers: ['短', '数据', '很长'.repeat(15)],
      rows: [['a', '中𠮷'.repeat(4), '']],
    })
    expect(columnWidths(buffer)).toEqual([12, 18, 48])
  })

  it('数组按前 100 行的显示宽度采样，第 101 行仅参与写入', async () => {
    const rows = Array.from({ length: 99 }, () => ['', '', '', ''])
    rows.push(['e\u0301'.repeat(12), '👩‍💻'.repeat(7), '👍🏽'.repeat(8), '🇨🇳'.repeat(9)])
    rows.push(Array.from({ length: 4 }, () => '中'.repeat(30)))
    const buffer = await encodeFixture({ headers: ['组合', '职业', '肤色', '旗帜'], rows })
    expect(columnWidths(buffer)).toEqual([14, 16, 18, 20])
    expect(strFromU8(unzipSync(buffer)[sheetPath]!)).toContain('r="A102"')
  })

  it('分页导出只按表头估宽，完整写入各页', async () => {
    const chunks: Uint8Array[] = []
    const pages = [[['中'.repeat(30), '第 1 页']], [['下一行', '第 2 页']]]
    await runtime.runPromise(
      Effect.gen(function* () {
        const storage = yield* StorageService
        const policy = yield* transferPolicy('users')
        const file = yield* writePagedSpreadsheet(
          {
            format: 'xlsx',
            name: '分页',
            objectKey: 'exports/paged-width',
            headers: ['短', '👩🏽‍💻'.repeat(6)],
            policy,
          },
          () => Effect.succeed(pages.shift() ?? []),
        )
        yield* storage.downloadTo({
          ...file,
          maxBytes: policy.maxOutputBytes,
          write: async (chunk) => {
            chunks.push(chunk)
          },
        })
      }),
    )
    const buffer = Buffer.concat(chunks)
    expect(columnWidths(buffer)).toEqual([12, 14])
    expect(strFromU8(unzipSync(buffer)[sheetPath]!)).toContain('第 2 页')
  })

  it('CSV 解析支持 UTF-8 BOM、引号逗号、转义引号与 CRLF/LF 混合换行', async () => {
    const csv = '\uFEFF姓名,备注\r\n"张三,李四","他说""你好"""\r\n王五,"多行\n内容"\r\n\r\n'
    const parsed = await decodeFixture({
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

  it('CSV 按记录起始行定位错误，带引号字段内的 CRLF 只计一次换行', async () => {
    const csv = '\uFEFFa,b\r\n1,"甲\r\n乙"\r\n2,"丙\n丁\r戊"\n3,末行\r\n\r\n'
    const data = await decodeFixture({
      buffer: encoder.encode(csv),
      filename: 'multi-line.csv',
      includeRowNumbers: true,
    })
    expect(data.rows).toEqual([
      ['1', '甲\r\n乙'],
      ['2', '丙\n丁\r戊'],
      ['3', '末行'],
    ])
    expect(data.rowNumbers).toEqual([2, 4, 7])
  })

  it('CSV 保留含分隔符的空字段记录', async () => {
    const parsed = await decodeFixture({
      buffer: encoder.encode('a,b\n1,2\n,\n'),
      filename: 'plain.CSV',
    })
    expect(parsed.headers).toEqual(['a', 'b'])
    expect(parsed.rows).toEqual([
      ['1', '2'],
      ['', ''],
    ])
  })

  it('显式 CSV 或 XLSX 扩展名必须与内容匹配，格式不由 MIME 或 ZIP 文件头覆盖', async () => {
    const xlsx = await buildWorkbook(1)
    await expect(
      decodeFixture({ buffer: xlsx, filename: 'mismatch.CSV', mimeType: XLSX_MIME }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b\n1,2'),
        filename: 'mismatch.xlsx',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('损坏的 .xlsx 缓冲区抛出 422 应用错误，且含非法字符的工作表名会被清洗后正常往返', async () => {
    await expect(
      decodeFixture({
        buffer: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]),
        filename: 'broken.xlsx',
        mimeType: XLSX_MIME,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })

    const emptyDataBuffer = await encodeFixture({
      sheetName: '导出/2026:Q1*?[模板]',
      headers: ['列A', '列B'],
      rows: [],
    })
    const parsed = await decodeFixture({
      buffer: emptyDataBuffer,
      filename: 'empty-rows.xlsx',
    })
    expect(parsed.headers).toEqual(['列A', '列B'])
    expect(parsed.rows).toEqual([])
  })

  it('超宽 CSV 在循环内立即以 422 拒绝，避免补齐空单元格时 OOM', async () => {
    const wideHeader = Array.from({ length: 300 }, (_, index) => `c${index}`).join(',')
    await expect(
      decodeFixture({
        buffer: encoder.encode(`${wideHeader}\n${'1,'.repeat(299)}1\n`),
        filename: 'wide.csv',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('超出 maxRows / maxCells 上限的 CSV 以 422 拒绝', async () => {
    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b\n1,2\n3,4\n5,6\n'),
        filename: 'rows.csv',
        maxRows: 2,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })

    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b,c\n1,2,3\n4,5,6\n'),
        filename: 'cells.csv',
        maxCells: 5,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('CSV 文件大小按 UTF-8 字节计算，恰好达到字节、行列和单元格上限时保留全部数据', async () => {
    const buffer = encoder.encode('\uFEFF甲,乙\r\n一,二\r\n三,四\r\n')
    const input = { buffer, filename: 'exact.csv', maxRows: 2, maxColumns: 2, maxCells: 6 }
    await expect(decodeFixture({ ...input, maxBytes: buffer.byteLength })).resolves.toEqual({
      headers: ['甲', '乙'],
      rows: [
        ['一', '二'],
        ['三', '四'],
      ],
    })
    await expect(
      decodeFixture({ ...input, maxBytes: buffer.byteLength - 1 }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('超出字节上限的缓冲区在入口即以 422 拒绝', async () => {
    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b\n1,2\n'),
        filename: 'big.csv',
        maxBytes: 4,
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('非 UTF-8（GBK 字节）CSV 以 422 拒绝，不静默解码为乱码', async () => {
    // GBK 编码的“你好”字节序列不是合法 UTF-8，严格解码必须失败
    await expect(
      decodeFixture({
        buffer: new Uint8Array([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x62, 0x0a]),
        filename: 'gbk.csv',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('未闭合引号与字段中途裸引号的 CSV 以 422 拒绝', async () => {
    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b\n"未闭合,2\n'),
        filename: 'unclosed.csv',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('未闭合'),
    })

    await expect(
      decodeFixture({
        buffer: encoder.encode('a,b\nfoo"bar,baz\n'),
        filename: 'mid-quote.csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
  })

  it('含 NUL 的伪文本 CSV 以 422 拒绝，防止二进制内容伪装成 CSV', async () => {
    // 合法 UTF-8 但含 NUL 控制字节：文本解码不会失败，必须靠控制字节校验拦截
    const binaryLike = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0x31, 0x00, 0x32, 0x0a])
    await expect(
      decodeFixture({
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

  it('在解压前拒绝中央目录指向 pad.bin 载荷内的稀疏工作表', async () => {
    const buffer = await overlappingWorkbook()
    expect(strFromU8(unzipSync(buffer)[sheetPath]!)).toContain('r="A8"')
    await expect(
      decodeFixture({ buffer, filename: 'overlap.xlsx', maxRows: 5 }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('ZIP 条目区间'),
    })
  })

  it.each([
    ['文件名', 30],
    ['压缩方式', 8],
    ['压缩大小', 18],
    ['原始大小', 22],
    ['校验和', 14],
  ] as const)('拒绝本地头与中央目录的%s冲突', async (_field, offset) => {
    const buffer = Buffer.from(zipSync(unzipSync(await buildWorkbook(1)), { level: 0 }))
    buffer[offset] = buffer[offset]! ^ 1
    await expect(decodeFixture({ buffer, filename: 'mismatch.xlsx' })).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('ZIP'),
    })
  })

  it('拒绝未列入中央目录的本地条目', async () => {
    const zip = Buffer.from(
      zipSync({ 'pad.bin': new Uint8Array([1]), ...unzipSync(await buildWorkbook(1)) }),
    )
    const cd = centralDirectory(zip)
    const buffer = Buffer.concat([zip.subarray(0, cd), zip.subarray(cd + 46 + 'pad.bin'.length)])
    const end = buffer.length - 22
    for (const field of [8, 10]) {
      buffer.writeUInt16LE(buffer.readUInt16LE(end + field) - 1, end + field)
    }
    buffer.writeUInt32LE(end - cd, end + 12)
    await expect(decodeFixture({ buffer, filename: 'gap.xlsx' })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('ZIP 条目区间'),
    })
  })

  it('接受单卷 ZIP64 目录，拒绝定位器指向其他位置', async () => {
    const zip = Buffer.from(await buildWorkbook(1))
    const end = zip.length - 22
    const count = BigInt(zip.readUInt16LE(end + 10))
    const record = Buffer.alloc(56 + 20)
    record.writeUInt32LE(0x06064b50)
    record.writeBigUInt64LE(44n, 4)
    record.writeUInt16LE(45, 12)
    record.writeUInt16LE(45, 14)
    record.writeBigUInt64LE(count, 24)
    record.writeBigUInt64LE(count, 32)
    record.writeBigUInt64LE(BigInt(end - centralDirectory(zip)), 40)
    record.writeBigUInt64LE(BigInt(centralDirectory(zip)), 48)
    record.writeUInt32LE(0x07064b50, 56)
    record.writeBigUInt64LE(BigInt(end), 64)
    record.writeUInt32LE(1, 72)
    zip.fill(0xff, end + 8, end + 20)
    const buffer = Buffer.concat([zip.subarray(0, end), record, zip.subarray(end)])
    const input = { buffer, filename: 'zip64.xlsx' }
    await expect(decodeFixture(input)).resolves.toMatchObject({ headers: ['甲', '乙'] })
    buffer.writeBigUInt64LE(0n, end + 64)
    await expect(decodeFixture(input)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('ZIP'),
    })
  })

  it('拒绝重复部件、失真的解压大小与描述符、损坏的载荷和尾部附加数据', async () => {
    const workbook = Buffer.from(await buildWorkbook(1))
    const descriptor = workbook.indexOf('PK\x07\x08')
    expect(descriptor).toBeGreaterThan(0)
    const parts = unzipSync(workbook)
    const duplicate = zipSync({ ...parts, [sheetPath.toUpperCase()]: parts[sheetPath]! })
    const badSize = Buffer.from(zipSync(parts))
    badSize.writeUInt32LE(1, 22)
    badSize.writeUInt32LE(1, centralDirectory(badSize) + 24)
    const badCrc = Buffer.from(zipSync({ 'pad.bin': new Uint8Array([1]), ...parts }, { level: 0 }))
    badCrc[30 + 'pad.bin'.length] = 2
    const trailing = Buffer.concat([workbook, Buffer.from([0])])
    workbook.writeUInt32LE(0, descriptor + 8)
    await Promise.all(
      [duplicate, badSize, badCrc, trailing, workbook].map((buffer) =>
        expect(decodeFixture({ buffer, filename: 'bad.xlsx' })).rejects.toMatchObject({
          status: 422,
          message: expect.stringContaining('ZIP'),
        }),
      ),
    )
  })

  it.each([
    ['DOCTYPE', sheetPath, '<!DOCTYPE worksheet><worksheet/>'],
    ['多根', sheetPath, '<worksheet/><worksheet/>'],
    ['未声明前缀', sheetPath, '<w:worksheet/>'],
    ['重复属性', sheetPath, '<worksheet a="1" a="2"/>'],
    ['相同展开属性名', sheetPath, '<worksheet xmlns:p="u" xmlns:q="u" p:x="1" q:x="2"/>'],
    [
      '重叠行号',
      sheetPath,
      '<worksheet><sheetData><row r="1"/><row r="1"/></sheetData></worksheet>',
    ],
    [
      '行号与命名空间混淆',
      sheetPath,
      '<worksheet><sheetData><row xmlns:r="8"/></sheetData></worksheet>',
    ],
    [
      '外部工作表',
      'xl/_rels/workbook.xml.rels',
      '<Relationships><Relationship Type="test/worksheet" TargetMode="External" Target="sheet.xml"/></Relationships>',
    ],
  ])('在打开工作簿前拒绝%s', async (_case, part, xml) => {
    const buffer = zipSync({ [part]: strToU8(xml) })
    await expect(decodeFixture({ buffer, filename: 'unsafe.xlsx' })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('XML'),
    })
  })

  it('业务配额只计算首表数据，保留稀疏行号并允许其他说明表', async () => {
    const parts = unzipSync(await buildWorkbook(2))
    parts[sheetPath] = unzipSync(await buildSparseXlsx('A100'))[sheetPath]!
    const parsed = await decodeFixture({
      buffer: zipSync(parts),
      filename: 'one.xlsx',
      maxRows: 1,
      includeRowNumbers: true,
    })
    expect(parsed.rowNumbers).toEqual([100])
    expect(parsed.rows).toEqual([['3', '']])
    await expect(
      decodeFixture({ buffer: await buildWorkbook(2), filename: 'two.xlsx', maxRows: 1 }),
    ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('业务配额') })
  })

  it.each(['-1', '1', '99999999999', '', 'NaN'])(
    '拒绝超出实际共享字符串表的引用 %s',
    async (value) => {
      const parts = unzipSync(await buildWorkbook(1))
      parts['xl/sharedStrings.xml'] = strToU8('<sst count="20"><si><t>唯一字符串</t></si></sst>')
      parts[sheetPath] = strToU8(
        '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>' +
          value +
          '</v></c></row></sheetData></worksheet>',
      )
      await expect(
        decodeFixture({ buffer: zipSync(parts), filename: 'sst.xlsx' }),
      ).rejects.toMatchObject({ status: 422, message: expect.stringContaining('XML') })
    },
  )

  it('xlsx 稀疏超大行在读取前即以 422 拒绝，避免按最大行分配巨量数组', async () => {
    const buffer = await buildSparseXlsx('A1048577')
    await expect(
      decodeFixture({
        buffer,
        filename: 'sparse-rows.xlsx',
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
      decodeFixture({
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
      decodeFixture({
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
        ' '.repeat(70000) +
        "<w:worksheet xmlns:w='http://schemas.openxmlformats.org/spreadsheetml/2006/main'>" +
        "<w:sheetData><w:row r = '1048577'><w:c r='A1048577'/></w:row></w:sheetData></w:worksheet>",
    )
    await expect(
      decodeFixture({
        buffer: zipSync(source, { level: 0 }),
        filename: 'relocated.xlsx',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      message: expect.stringContaining('数据行数'),
    })

    source['xl/worksheets/sheet1.part'] = strToU8('无法解析的工作表部件')
    await expect(
      decodeFixture({
        buffer: zipSync(source),
        filename: 'relocated-invalid.xlsx',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      message: expect.stringContaining('工作表关系'),
    })
  })

  it.each([
    ['显式维度', "<dimension ref = 'A1:A1048577'/>", '数据行数'],
    ['单独的行号', '<sheetData><row r="1048577"/></sheetData>', '数据行数'],
    ['单元格行号', '<sheetData><row r="1"><c r="A8"/></row></sheetData>', '数据行数'],
    ['单元格列号', '<sheetData><row r="1"><c r="C1"/></row></sheetData>', '列数'],
    ['限额内的重复列', '<sheetData><row><c r="A1"/><c r="A1"/></row></sheetData>', '列数'],
    ['限额内的逆序列', '<sheetData><row><c r="B1"/><c r="A1"/></row></sheetData>', '列数'],
    ['限额内的错位行', '<sheetData><row><c r="A2"/></row></sheetData>', '数据行数'],
    ['无坐标的物理行', '<sheetData><row r="1048576"/><row/></sheetData>', '数据行数'],
    ['无坐标的物理列', '<sheetData><row><c/><c/><c/></row></sheetData>', '列数'],
    [
      '重复坐标的物理列',
      "<sheetData><row><c r='A1'/><c r='A1'/><c r='A1'/></row></sheetData>",
      '列数',
    ],
  ])('展开前校验 %s', async (_name, body, message) => {
    const xml = '<worksheet>' + body + '</worksheet>'
    await expect(
      decodeFixture({
        buffer: zipSync({ [sheetPath]: strToU8(xml) }),
        filename: 'bounds.xlsx',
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
      decodeFixture({
        buffer,
        filename: 'sparse-wide.xlsx',
      }),
    ).rejects.toMatchObject({
      code: 'UNPROCESSABLE_ENTITY',
      status: 422,
      message: expect.stringContaining('列数'),
    })
  })

  it('ZIP 条目数超限时以 422 拒绝', async () => {
    const parts = unzipSync(await buildWorkbook(1))
    for (let index = 0; index < 1024; index += 1) {
      parts[`media/item-${index}.bin`] = new Uint8Array([0])
    }
    await expect(
      decodeFixture({ buffer: zipSync(parts), filename: 'entries.xlsx' }),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('ZIP 条目数量'),
    })
  })

  it('工作表数超限时以 422 拒绝', async () => {
    const buffer = await buildWorkbook(65)
    await expect(decodeFixture({ buffer, filename: 'sheets.xlsx' })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('工作表数量'),
    })
  })

  it('所有工作表共享累计单元格预算，允许恰好达到上限', async () => {
    const buffer = await buildWorkbook(2)
    const input = { buffer, filename: 'workbook.xlsx', maxColumns: 2 }
    await expect(decodeFixture({ ...input, maxCells: 12 })).resolves.toEqual({
      headers: ['甲', '乙'],
      rows: [
        ['1', '2'],
        ['3', '4'],
      ],
    })
    await expect(decodeFixture({ ...input, maxCells: 11 })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('工作簿累计单元格预算'),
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
      decodeFixture({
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
    const buffer = await encodeFixture({ headers: ['序号', '描述'], rows })
    expect(unzipSync(buffer)[sheetPath]!.byteLength).toBeGreaterThan(16 * 1024)

    const parsed = await decodeFixture({ buffer, filename: 'chunked.xlsx' })
    expect(parsed.headers).toEqual(['序号', '描述'])
    expect(parsed.rows).toHaveLength(200)
    expect(parsed.rows[199]).toEqual(['第199行', `描述-199-${'x'.repeat(40)}`])
  })
})

const FORMULA_PREFIXES = ['=', '+', '-', '@'] as const
const LEADING_WHITESPACE = ['', ' ', '\t', '\n'] as const
const SAFE_CELL = fc.stringMatching(/^[A-Za-z0-9 ]{0,20}$/)
const FORMULA_CELL = fc
  .tuple(
    fc.constantFrom(...LEADING_WHITESPACE),
    fc.constantFrom(...FORMULA_PREFIXES),
    fc.stringMatching(/^[A-Za-z0-9 ()]{0,20}$/),
  )
  .map(([whitespace, prefix, rest]) => `${whitespace}${prefix}${rest}`)

function csvFixture(headers: string[], rows: string[][]) {
  return encodeFixture({ headers, rows, format: 'csv' })
}
describe('CSV 编码', () => {
  it('中和表头与数据的公式，以 UTF-8 BOM 和 CRLF 输出', async () => {
    const bytes = await csvFixture(
      ['=标题', '空白前缀', '正数', '负数', '缺省值', '布尔值', '大整数'],
      [['+SUM(1,2)', '\t @危险', '12', '-3', '', 'true', '4']],
    )
    expect(bytes.slice(0, 3)).toEqual(Uint8Array.of(0xef, 0xbb, 0xbf))
    expect(new TextDecoder().decode(bytes)).toBe(
      "'=标题,空白前缀,正数,负数,缺省值,布尔值,大整数\r\n\"'+SUM(1,2)\",'\t @危险,12,'-3,,true,4\r\n",
    )
  })

  it('保留字段内的逗号、双引号和换行', async () => {
    const bytes = await csvFixture(['说明'], [['第一行,"引号"\n第二行']])
    expect(new TextDecoder().decode(bytes)).toBe('说明\r\n"第一行,""引号""\n第二行"\r\n')
  })
})

it('随机 CSV 文本无损、带 BOM 和 CRLF，公式中和幂等', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(SAFE_CELL, SAFE_CELL), { maxLength: 5 }),
      FORMULA_CELL,
      async (rows, cell) => {
        const bytes = await csvFixture(['a', 'b'], rows)
        expect([...bytes.subarray(0, 3)]).toEqual([239, 187, 191])
        const decode = (data: Uint8Array) => new TextDecoder().decode(data)
        expect(decode(bytes).split('\r\n')).toEqual([
          'a,b',
          ...rows.map((row) => row.join(',')),
          '',
        ])
        const protectedText = decode(await csvFixture(['h'], [[cell]]))
        expect(protectedText).toContain("'" + cell)
        expect(protectedText).toBe(decode(await csvFixture(['h'], [["'" + cell]])))
      },
    ),
  )
})
