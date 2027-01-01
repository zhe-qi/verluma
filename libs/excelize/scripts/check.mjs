import assert from 'node:assert/strict'

import {
  checkExcelize,
  inspectWorkbook,
  readRows,
  readStructuredRows,
  writeRows,
} from '../src/index.ts'

// 使用运行镜像的非特权账号和实际可执行文件，校验协议版本、各项操作及临时目录。
const options = {
  signal: new AbortController().signal,
  limits: {
    maxInputBytes: 65536,
    maxOutputBytes: 65536,
    maxTempBytes: 1048576,
    maxUnzipBytes: 1048576,
    maxRows: 1,
    maxColumns: 1,
    maxCells: 1,
    maxFrameBytes: 65536,
    maxSheets: 1,
    timeoutMs: 10000,
    memoryBytes: 67108864,
    cpu: 1,
    maxProcesses: 1,
    maxQueue: 0,
    queueTimeoutMs: 1000,
  },
}
await checkExcelize(options.signal)
const pieces = []
const name = '模板'
const header = '编号'
const result = await writeRows({
  ...options,
  sheets: [{ name, columns: [{ header }], rows: [] }],
  output: {
    async write(bytes) {
      pieces.push(bytes)
    },
  },
})
assert.equal(
  pieces.reduce((size, block) => size + block.byteLength, 0),
  result.bytes,
)
async function* source() {
  yield* pieces
}
const info = await inspectWorkbook(source(), options)
assert.equal(info.sheets[0].name, name)
let batches = 0
for await (const batch of readRows(source(), options)) {
  assert.deepEqual(batch.rows, [{ line: 1, fields: [header] }])
  batches++
}
assert.equal(batches, 1)
const structured = await Array.fromAsync(readStructuredRows(source(), options))
assert.equal(structured.length, 1)
assert.equal(structured[0].sheet.name, name)
assert.equal(structured[0].rows[0].cells[0].value, header)
assert.equal(structured[0].rows[0].cells[0].formula, false)

// 部署检查也要确认三个输入入口在打开工作簿前返回预检原因。
async function* broken() {
  yield Buffer.of(80, 75, 3, 4)
}
const invalid = { code: 'FILE_INVALID', reason: 'ZIP_INVALID' }
await assert.rejects(inspectWorkbook(broken(), options), invalid)
await assert.rejects(readRows(broken(), options).next(), invalid)
await assert.rejects(readStructuredRows(broken(), options).next(), invalid)
