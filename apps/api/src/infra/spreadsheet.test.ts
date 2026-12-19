import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'

import { init } from 'excelize-wasm'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { buildStyledXlsx, parseSpreadsheetBuffer } from './spreadsheet.ts'

const encoder = new TextEncoder()

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const sheetPath = 'xl/worksheets/sheet1.xml'
const testExcelize = init(fileURLToPath(import.meta.resolve('excelize-wasm/excelize.wasm.gz')))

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

async function buildWorkbook(sheetCount: number): Promise<Uint8Array> {
  const excelize = await testExcelize
  const file = excelize.NewFile()
  for (let number = 1; number <= sheetCount; number += 1) {
    const name = `Sheet${number}`
    if (number > 1) {
      const { error } = file.NewSheet(name)
      if (error) {
        throw new Error(`创建工作表失败：${error}`)
      }
    }
    file.SetSheetRow(name, 'A1', ['甲', '乙'])
    file.SetSheetRow(name, 'A2', ['1', '2'])
    file.SetSheetRow(name, 'A3', ['3', '4'])
  }
  const written = file.WriteToBuffer()
  if (written.error || !(written.buffer instanceof Uint8Array)) {
    throw new Error(`构造工作簿失败：${written.error ?? '未知错误'}`)
  }
  return written.buffer
}

/** 构造仅含离散单元引用的稀疏工作簿（模拟恶意超大维度表） */
async function buildSparseXlsx(cellRef: string): Promise<Uint8Array> {
  const excelize = await testExcelize
  const file = excelize.NewFile()
  file.SetSheetRow('Sheet1', 'A1', ['列A', '列B'])
  file.SetCellValue('Sheet1', cellRef, '稀疏值')
  const written = file.WriteToBuffer()
  if (written.error || !(written.buffer instanceof Uint8Array)) {
    throw new Error(`构造测试工作簿失败：${written.error ?? '未知错误'}`)
  }
  return written.buffer
}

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

  it('CSV 按记录起始行定位错误，带引号字段内的 CRLF 只计一次换行', async () => {
    const csv = '\uFEFFa,b\r\n1,"甲\r\n乙"\r\n2,"丙\n丁\r戊"\n3,末行\r\n\r\n'
    const data = await parseSpreadsheetBuffer({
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

  it('CSV 仅用扩展名也能识别，并跳过末尾空行', async () => {
    const parsed = await parseSpreadsheetBuffer({
      buffer: encoder.encode('a,b\n1,2\n,\n'),
      filename: 'plain.CSV',
    })
    expect(parsed.headers).toEqual(['a', 'b'])
    expect(parsed.rows).toEqual([['1', '2']])
  })

  it('显式 CSV 或 XLSX 扩展名必须与内容匹配，格式不由 MIME 或 ZIP 文件头覆盖', async () => {
    const xlsx = await buildWorkbook(1)
    await expect(
      parseSpreadsheetBuffer({ buffer: xlsx, filename: 'mismatch.CSV', mimeType: XLSX_MIME }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
    await expect(
      parseSpreadsheetBuffer({
        buffer: encoder.encode('a,b\n1,2'),
        filename: 'mismatch.xlsx',
        mimeType: 'text/csv',
      }),
    ).rejects.toMatchObject({ code: 'UNPROCESSABLE_ENTITY', status: 422 })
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

  it('CSV 文件大小按 UTF-8 字节计算，恰好达到字节、行列和单元格上限时保留全部数据', async () => {
    const buffer = encoder.encode('\uFEFF甲,乙\r\n一,二\r\n三,四\r\n')
    const input = { buffer, filename: 'exact.csv', maxRows: 2, maxColumns: 2, maxCells: 4 }
    await expect(
      parseSpreadsheetBuffer({ ...input, maxBytes: buffer.byteLength }),
    ).resolves.toEqual({
      headers: ['甲', '乙'],
      rows: [
        ['一', '二'],
        ['三', '四'],
      ],
    })
    await expect(
      parseSpreadsheetBuffer({ ...input, maxBytes: buffer.byteLength - 1 }),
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

  it('在解压前拒绝中央目录指向 pad.bin 载荷内的稀疏工作表', async () => {
    const buffer = await overlappingWorkbook()
    expect(strFromU8(unzipSync(buffer)[sheetPath]!)).toContain('r="A8"')
    await expect(
      parseSpreadsheetBuffer({ buffer, filename: 'overlap.xlsx', maxRows: 5 }),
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
    await expect(
      parseSpreadsheetBuffer({ buffer, filename: 'mismatch.xlsx' }),
    ).rejects.toMatchObject({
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
    await expect(parseSpreadsheetBuffer({ buffer, filename: 'gap.xlsx' })).rejects.toMatchObject({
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
    await expect(parseSpreadsheetBuffer(input)).resolves.toMatchObject({ headers: ['甲', '乙'] })
    buffer.writeBigUInt64LE(0n, end + 64)
    await expect(parseSpreadsheetBuffer(input)).rejects.toMatchObject({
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
        expect(parseSpreadsheetBuffer({ buffer, filename: 'bad.xlsx' })).rejects.toMatchObject({
          status: 422,
          message: expect.stringContaining('ZIP'),
        }),
      ),
    )
  })

  it.each([
    ['DOCTYPE', sheetPath, '<!DOCTYPE worksheet><worksheet/>'],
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
    await expect(parseSpreadsheetBuffer({ buffer, filename: 'unsafe.xlsx' })).rejects.toMatchObject(
      {
        status: 422,
        message: expect.stringContaining('XML'),
      },
    )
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
    ['单独的行号', '<sheetData><row r="8"/></sheetData>', '数据行数'],
    ['单元格行号', '<sheetData><row r="1"><c r="A8"/></row></sheetData>', '数据行数'],
    ['单元格列号', '<sheetData><row r="1"><c r="C1"/></row></sheetData>', '列数'],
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

  it('ZIP 条目数超限时以 422 拒绝', async () => {
    const parts = unzipSync(await buildWorkbook(1))
    for (let index = 0; index < 1024; index += 1) {
      parts[`media/item-${index}.bin`] = new Uint8Array([0])
    }
    await expect(
      parseSpreadsheetBuffer({ buffer: zipSync(parts), filename: 'entries.xlsx' }),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('ZIP 条目数量'),
    })
  })

  it('工作表数超限时以 422 拒绝', async () => {
    const buffer = await buildWorkbook(65)
    await expect(parseSpreadsheetBuffer({ buffer, filename: 'sheets.xlsx' })).rejects.toMatchObject(
      {
        status: 422,
        message: expect.stringContaining('工作表数量'),
      },
    )
  })

  it('所有工作表共享累计单元格预算，允许恰好达到上限', async () => {
    const buffer = await buildWorkbook(2)
    const input = { buffer, filename: 'workbook.xlsx', maxColumns: 2 }
    await expect(parseSpreadsheetBuffer({ ...input, maxCells: 10 })).resolves.toEqual({
      headers: ['甲', '乙'],
      rows: [
        ['1', '2'],
        ['3', '4'],
      ],
    })
    await expect(parseSpreadsheetBuffer({ ...input, maxCells: 9 })).rejects.toMatchObject({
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
    expect(unzipSync(buffer)[sheetPath]!.byteLength).toBeGreaterThan(16 * 1024)

    const parsed = await parseSpreadsheetBuffer({ buffer, filename: 'chunked.xlsx' })
    expect(parsed.headers).toEqual(['序号', '描述'])
    expect(parsed.rows).toHaveLength(200)
    expect(parsed.rows[199]).toEqual(['第199行', `描述-199-${'x'.repeat(40)}`])
  })
})
