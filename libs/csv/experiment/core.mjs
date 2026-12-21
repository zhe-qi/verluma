import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// 历史实验只能显式指定旧提交的工作树，禁止解析到当前项目的业务实现。
const archive = process.env.CSV_HISTORY_ROOT
if (!archive) {
  throw new Error('历史整表实验需指定 CSV_HISTORY_ROOT，详见包说明')
}
const historical = (file) => import(pathToFileURL(resolve(archive, 'apps/api/src', file)).href)
const { parseSpreadsheetBuffer } = await historical('infra/spreadsheet.ts')
const { buildUtf8BomCsv } = await historical('shared/csv.ts')

export function fixture(size, profile) {
  const headers = ['编号', '状态', '名称', '分组', '说明', '日期', '备注', '文本']
  const rows = Array.from({ length: Number(size) }, (_, i) => [
    String(i + 1),
    i % 3 ? '启用' : '禁用',
    '测试🌏' + i,
    '组,' + (i % 20),
    i % 13 ? '普通文本' : '第一行\r\n第二行',
    '2026-12-21',
    i % 5 ? '' : '包含"双引号"',
    i % 7 ? '中文数据' : ' =1+2',
  ])
  if (profile === 'long') {
    for (const row of rows) {
      row[4] += '长文本'.repeat(700)
    }
  }
  const matrix = [headers, ...rows]
  const input = Buffer.from(buildUtf8BomCsv(headers, rows))
  return { headers, rows, matrix, input }
}
export async function load(engine) {
  const baseline = (buffer) =>
    parseSpreadsheetBuffer({
      buffer,
      filename: 'test.csv',
      maxRows: 50000,
      includeRowNumbers: true,
    })
  const sum = (data) => data.rows.reduce((s, r) => s + (r[1] === '启用' ? Number(r[0]) : 0), 0)
  const native = engine.startsWith('napi')
    ? createRequire(import.meta.url)('./target/lab.node')
    : null
  const wasm =
    engine === 'wasm'
      ? (
          await WebAssembly.instantiate(
            await readFile(
              new URL(
                './target/wasm32-unknown-unknown/release/verluma_csv_lab.wasm',
                import.meta.url,
              ),
            ),
          )
        ).instance.exports
      : null
  function bytes(buf, mode) {
    if (native) {
      return native.bytes(buf, mode)
    }
    const p = wasm.reserve(buf.length)
    new Uint8Array(wasm.memory.buffer, p, buf.length).set(buf)
    const len = wasm.process(mode)
    if (len < 0) {
      throw Error('解析失败')
    }
    const start = wasm.output()
    const view = Buffer.from(wasm.memory.buffer, start, len)
    return mode === 1 ? Buffer.from(view) : view
  }
  function read(buf) {
    if (engine === 'node') {
      return baseline(buf)
    }
    const [table, rowNumbers] =
      engine === 'napi' ? native.parse(buf) : JSON.parse(bytes(buf, 0).toString())
    return { headers: table[0] ?? [], rows: table.slice(1), rowNumbers }
  }
  function write({ headers, rows, matrix }) {
    if (engine === 'node') {
      return buildUtf8BomCsv(headers, rows)
    }
    if (engine === 'napi') {
      return native.encode(matrix)
    }
    return bytes(Buffer.from(JSON.stringify(matrix)), 1)
  }
  return { read, write, baseline, bytes, sum }
}
