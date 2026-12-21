import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createCsvPool } from '../src/index.ts'

const [engine, operation, shape, size, rounds = '1', clients = '1', preset] = process.argv.slice(2)
const count = Number(size)
const repeat = Number(rounds)
const concurrency = Number(clients)
const decimal = (x) => Math.round(x * 100) / 100
const rss = () => decimal(process.memoryUsage.rss() / 1048576)
const report = (result) => process.stdout.write(JSON.stringify(result) + '\n')
const quantile = (sorted, p) => decimal(sorted[Math.ceil(sorted.length * p) - 1])
const sort = (values) => values.toSorted((a, b) => a - b)

if (!engine || engine === 'compare' || engine === 'paired') {
  const paired = engine === 'paired'
  const compare = engine === 'compare'
  const engines = compare ? ['scalar', 'fixed', 'node'] : ['node', 'fixed', 'adaptive']
  if (compare && operation !== 'current') {
    engines.unshift('before')
  }
  const samples = paired
    ? [
        ['long', 10000, 1, 1],
        ['sparse', 10000, 1, 1],
        ['dense', 10000, 1, 1],
        ['short', 100000, 1, 1],
      ]
    : compare
      ? [
          ['long', 10000, 5, 1],
          ['sparse', 10000, 5, 1],
          ['dense', 10000, 5, 1],
          ['escaped', 10000, 3, 1],
          ['short', 100000, 5, 1],
          ['short', 1000000, 1, 1],
          ['slow', 10000, 1, 1],
          ['mixed', 10000, 100, 4],
        ]
      : [
          ['short', 2000, 5, 1],
          ['short', 100000, 3, 1],
          ['short', 1000000, 1, 1],
          ['long', 10000, 2, 1],
          ['escaped', 10000, 2, 1],
          ['wide', 10000, 2, 1],
          ['narrow', 10000, 2, 1],
          ['parallel', 10000, 10, 4],
          ['mixed', 10000, 100, 4],
          ['slow', 10000, 1, 1],
        ]
  // 六种顺序分别执行一轮，避免总在相同时段运行同一版本。
  const orders = paired
    ? [
        'before scalar fixed',
        'scalar fixed before',
        'fixed before scalar',
        'fixed scalar before',
        'scalar before fixed',
        'before fixed scalar',
      ].map((order) => order.split(' '))
    : [engines]
  for (const order of orders) {
    for (const [profile, n, times, parallel] of samples) {
      const actions = paired
        ? ['write', 'read']
        : profile === 'mixed'
          ? ['both']
          : ['read', 'write']
      for (const action of actions) {
        let expected
        for (const name of order) {
          // oxlint-disable-next-line no-await-in-loop -- 隔离每组峰值与 CPU 竞争
          const { stdout } = await promisify(execFile)(process.execPath, [
            '--expose-gc',
            import.meta.filename,
            name,
            action,
            profile,
            String(n),
            String(times),
            String(parallel),
            engine ? 'api' : 'original',
          ])
          const value = JSON.parse(stdout)
          expected ??= value
          assert.equal(value.digest, expected.digest)
          assert.equal(value.totalBytes, expected.totalBytes)
          report(value)
        }
        if (compare) {
          order.push(order.shift())
        }
      }
    }
  }
  process.exit(0)
}

// 只在实验进程按需加载已有的对照库。可显式指向独立实验目录，生产零依赖。
function library(pkg, version) {
  const root =
    process.env.CSV_BENCH_ROOT ??
    resolve(import.meta.dirname, '../../../node_modules/.pnpm', pkg + '@' + version)
  return createRequire(resolve(root, 'experiment.cjs'))(pkg)
}
const baseline = engine === 'node'
const parse = baseline && operation !== 'write' ? library('csv-parse', '7.0.3').parse : undefined
const stringify =
  baseline && operation !== 'read' ? library('csv-stringify', '6.9.0').stringify : undefined
const wideHeader = Array.from({ length: 128 }, (_, i) => 'h' + i)
// 复用旧实验的八列样本分布，每次只合成一行，避免基准本身常驻整表。
const historical = shape === 'history' || shape === 'history-long'
const suffix = shape === 'history-long' ? '长文本'.repeat(700) : ''
function historyRow(i) {
  return [
    String(i + 1),
    i % 3 ? '启用' : '禁用',
    '测试🌏' + i,
    '组,' + (i % 20),
    (i % 13 ? '普通文本' : '第一行\r\n第二行') + suffix,
    '2026-12-21',
    i % 5 ? '' : '包含"双引号"',
    i % 7 ? '中文数据' : ' =1+2',
  ]
}
function historyLine(i) {
  const fields = historyRow(i)
  fields[3] = '"' + fields[3] + '"'
  if (i % 13 === 0) {
    fields[4] = '"' + fields[4] + '"'
  }
  if (i % 5 === 0) {
    fields[6] = '"包含""双引号"""'
  }
  if (i % 7 === 0) {
    fields[7] = "' =1+2"
  }
  return fields.join(',') + '\r\n'
}
const headers = historical
  ? ['编号', '状态', '名称', '分组', '说明', '日期', '备注', '文本']
  : shape === 'wide'
    ? wideHeader
    : shape === 'narrow'
      ? ['h0', 'h'.repeat(wideHeader.join(',').length - 3)]
      : ['编号', '状态', '文本', '备注']
// 普通、稀疏和密集三组的文本列转义后均为 6300 字节。
const escaped = '文,"字"\r\n'.repeat(350)
const text =
  shape === 'long'
    ? '长文本'.repeat(700)
    : shape === 'sparse'
      ? '文'.repeat(2098) + 'aa"'
      : shape === 'dense'
        ? escaped + '文'.repeat(582) + 'ab'
        : shape === 'escaped'
          ? escaped
          : '测试🌏'
const quoted = '"' + text.replaceAll('"', '""') + '"'
const wide = Array.from({ length: 127 }, () => 'abc')
const equal = shape === 'wide' || shape === 'narrow'
const fixedFields = shape === 'wide' ? wide : ['z'.repeat(wide.join(',').length)]
const tail = equal
  ? fixedFields.join(',')
  : '启用,' + (text.includes('"') ? quoted : text) + ',"\'=1,2"'
const options = {
  limits: {
    maxBytes: 0xffffffff,
    maxColumns: 128,
    maxCells: 0xffffffff,
    maxRecordBytes: 65536,
    maxFieldBytes: 65536,
  },
  batch: {
    maxRows: 2000,
    targetBytes: 16384,
    maxInFlightBytes: 262144,
    adaptive:
      engine === 'adaptive' ? { minBytes: 4096, maxBytes: 131072, cooldownMs: 10 } : undefined,
  },
  timeoutMs: 180000,
}
if (preset === 'api') {
  Object.assign(options.limits, { maxRecordBytes: 1048576, maxFieldBytes: 262144 })
  Object.assign(options.batch, { maxRows: 512, targetBytes: 524288, maxInFlightBytes: 8388608 })
}
const old = resolve(import.meta.dirname, 'target/opt/before')
const open =
  engine === 'before'
    ? (await import(pathToFileURL(resolve(old, 'src/index.ts')).href)).createCsvPool
    : createCsvPool
const before = rss()
const cold = performance.now()
const pool = baseline
  ? undefined
  : await open({
      size: Math.min(2, concurrency),
      maxQueue: 8,
      queueTimeoutMs: 60000,
      shutdownTimeoutMs: 1000,
      assetDir:
        engine === 'before'
          ? resolve(old, 'dist')
          : resolve(import.meta.dirname, engine === 'scalar' ? 'target/opt/scalar' : '../dist'),
    })
const startup = decimal(performance.now() - cold)
const lag = monitorEventLoopDelay({ resolution: 2 })
const timings = [],
  first = [],
  admitted = []
const digest = createHash('sha256')
let totalBytes = 0
let batches = 0

async function run(client) {
  const hash = createHash('sha256')
  const policy = { ...options, signal: new AbortController().signal }
  const started = performance.now()
  let pulled = false
  let records = 0
  let bytes = 0
  const prefix = String(client) + '-'
  function markPull() {
    if (pulled) {
      return
    }
    pulled = true
    admitted.push(performance.now() - started)
  }
  async function* input() {
    markPull()
    let data = '\uFEFF' + headers.join(',') + '\r\n'
    for (let i = 1; i <= count; i++) {
      data += historical ? historyLine(i - 1) : prefix + i + ',' + tail + '\r\n'
      if (data.length >= 32768 || i === count) {
        const buffer = Buffer.from(data)
        bytes += buffer.length
        yield buffer
        data = ''
      }
    }
  }
  async function* rows() {
    markPull()
    for (let i = 1; i <= count; i++) {
      records++
      yield historical
        ? historyRow(i - 1)
        : equal
          ? [prefix + i, ...fixedFields]
          : [prefix + i, '启用', text, '=1,2']
    }
  }
  function record(fields) {
    hash.update(fields.join('\0') + '\x01')
    records++
  }
  function consume(buffer) {
    hash.update(buffer)
    bytes += buffer.length
  }
  if (operation === 'read' || (operation === 'both' && client % 2 === 0)) {
    if (baseline) {
      await pipeline(input(), parse({ bom: true, record_delimiter: '\r\n' }), async (iterable) => {
        for await (const fields of iterable) {
          if (!records) {
            first.push(performance.now() - started)
          }
          record(fields)
          if (shape === 'slow' && records % 400 === 0) {
            await sleep(10)
          }
        }
      })
    } else {
      for await (const event of pool.readCsv(input(), policy)) {
        if (event.kind === 'header') {
          first.push(performance.now() - started)
          record(event.fields)
          continue
        }
        batches++
        for (const row of event.rows) {
          assert.equal(row.ordinal, records)
          assert.equal(
            row.line,
            historical
              ? 1 + records + Math.ceil((records - 1) / 13)
              : 2 + (records - 1) * (shape === 'escaped' || shape === 'dense' ? 351 : 1),
          )
          record(row.fields)
        }
        if (shape === 'slow') {
          await sleep(10)
        }
      }
    }
    assert.equal(records, count + 1)
  } else {
    if (baseline) {
      async function* neutralized() {
        yield headers
        for await (const row of rows()) {
          yield row.map((value) =>
            /^[\t\r\n]|^\s*[=+@＝＋－＠-]/u.test(value) ? "'" + value : value,
          )
        }
      }
      await pipeline(
        neutralized(),
        stringify({ bom: true, record_delimiter: '\r\n' }),
        async (iterable) => {
          let held = 0
          for await (const buffer of iterable) {
            if (!bytes) {
              first.push(performance.now() - started)
            }
            consume(buffer)
            held += buffer.length
            if (shape === 'slow' && held >= 12000) {
              await sleep(10)
              held = 0
            }
          }
        },
      )
    } else {
      for await (const buffer of pool.writeCsv(headers, rows(), policy)) {
        if (!bytes) {
          first.push(performance.now() - started)
        } else {
          batches++
        }
        consume(buffer)
        if (shape === 'slow') {
          await sleep(10)
        }
      }
    }
    assert.equal(records, count)
  }
  if (historical) {
    const expected =
      shape === 'history-long' ? { 2000: 12755067 } : { 2000: 155067, 5000: 390903, 50000: 4008456 }
    assert.equal(bytes, expected[count])
  }
  totalBytes += bytes
  timings.push(performance.now() - started)
  return hash.digest('hex')
}
lag.enable()
await sleep(10)
const start = performance.now()
const cpuStart = process.cpuUsage()
let cpu
let ms
const checkpoints = []
try {
  for (let i = 0; i < repeat; i++) {
    // oxlint-disable-next-line no-await-in-loop -- 固定每轮并发，逐轮采集资源占用
    const summaries = await Promise.all(
      Array.from({ length: concurrency }, (_, j) => run(i * concurrency + j)),
    )
    for (const summary of summaries) {
      digest.update(summary)
    }
    if ((i + 1) % 10 === 0) {
      checkpoints.push(rss())
    }
    if (repeat > 1) {
      // oxlint-disable-next-line no-await-in-loop -- 每轮结束让事件循环的采样器运行一次
      await sleep(1)
    }
  }
  ms = performance.now() - start
  cpu = process.cpuUsage(cpuStart)
  await sleep(6)
} finally {
  lag.disable()
  await pool?.close()
}
const peak = decimal(process.resourceUsage().maxRSS / 1024)
const afterClose = rss()
global.gc?.()
await sleep(100)
const times = sort(timings)
report({
  engine,
  preset,
  operation,
  shape,
  count,
  repeat,
  concurrency,
  startup,
  ms: decimal(ms),
  cpuMs: decimal((cpu.user + cpu.system) / 1000),
  totalBytes,
  rowsPerSec: Math.round((count * repeat * concurrency * 1000) / ms),
  mibPerSec: decimal(((totalBytes / 1048576) * 1000) / ms),
  firstP95: quantile(sort(first), 0.95),
  sourceP95: quantile(sort(admitted), 0.95),
  p50: quantile(times, 0.5),
  p95: quantile(times, 0.95),
  p99: quantile(times, 0.99),
  lagP99: decimal(lag.percentile(99) / 1e6),
  lagMax: decimal(lag.max / 1e6),
  before,
  checkpoints,
  peak,
  afterClose,
  afterGc: rss(),
  batches,
  digest: digest.digest('hex'),
})
