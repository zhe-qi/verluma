// 在最终 API 镜像内以标准输入运行。只读挂载虚构样本，复用镜像内真实编译入口和模板。
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

const { createTypstCompiler, readPrintingTemplate } =
  await import('/app/apps/api/dist/printing-check.js')
const { sample } = await import('/examples/data.ts')
const peak = async () =>
  Math.ceil(Number(await readFile('/sys/fs/cgroup/memory.peak', 'utf8')) / 1048576)
const compiler = createTypstCompiler()
const dict = (count, long = false) => ({
  name: '出库方式',
  code: 'dispatch',
  status: 'active',
  items: Array.from({ length: count }, (_, i) => ({
    value: 'v' + String(i).padStart(long ? 63 : 4, '0'),
    label: long ? '长标签回归'.repeat(20) : '出库方式' + i,
    status: i % 5 ? 'active' : 'disabled',
  })),
})
async function measure(name) {
  const start = performance.now()
  const { templateName, ...input } =
    name === 'dict' || name === 'max'
      ? { templateName: 'dict-items', data: name === 'dict' ? dict(12) : dict(500, true) }
      : sample(name)
  const pdf = await compiler.compile({
    ...input,
    template: await readPrintingTemplate(templateName),
  })
  return { name, ms: Math.round(performance.now() - start), bytes: pdf.length }
}
const report = async (label, runs) => {
  const sorted = runs.map((r) => r.ms).sort((a, b) => a - b)
  const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1]
  console.log(
    JSON.stringify({
      label,
      n: runs.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      peakMiB: await peak(),
      runs,
    }),
  )
}
await report('首单', [await measure('dict')])
await report('串行', await Array.fromAsync(Array(20), () => measure('dict')))
const groups = await Array.fromAsync(Array(6), () =>
  Promise.all(['dict', 'report', 'statement', 'quotation-modern', 'issue'].map(measure)),
)
await report('五并发', groups.flat())
await report('500 条最长标签', [await measure('max')])

// 单独验证字节限制附近的长文，避免把小字典的资源开销当作通用上界。
const paragraphs = Array.from(
  { length: 1720 },
  (_, i) => String(i) + '原生排版验证用于观察长文档资源消耗情况。'.repeat(10),
)
const inputBytes = Buffer.byteLength(JSON.stringify(paragraphs))
const longStart = performance.now()
const longPdf = await compiler.compile({
  template:
    '#set text(font: "Noto Sans CJK SC", size:10pt, lang:"zh")\n#for p in json("data.json") {p;parbreak()}',
  data: paragraphs,
})
await report('近 1 MiB 长文', [
  {
    name: 'long',
    ms: Math.round(performance.now() - longStart),
    inputBytes,
    bytes: longPdf.length,
  },
])

const input = { template: await readPrintingTemplate('dict-items'), data: dict(12) }
const slow = {
  template:
    '#{let i = 0; for a in range(1000) {for b in range(1000) {for c in range(1000) {i += 1}}}; i}',
  data: {},
}
const cancel = new AbortController()
const start = performance.now()
const full = Promise.allSettled([
  compiler.compile({ ...slow, signal: cancel.signal }),
  ...Array.from({ length: 5 }, () => compiler.compile(input)),
])
await delay(2100)
cancel.abort()
const statuses = (await full).map((r) => r.reason?.code)
assert.deepEqual(statuses, ['ABORTED', 'BUSY', 'BUSY', 'BUSY', 'BUSY', 'BUSY'])
console.log('取消与排队', statuses, Math.round(performance.now() - start), 'ms')
await assert.rejects(createTypstCompiler({ timeoutMs: 200 }).compile(slow), { code: 'TIMEOUT' })
await assert.rejects(createTypstCompiler({ maxOutputBytes: 1024 }).compile(input), {
  code: 'LIMIT_EXCEEDED',
})
await assert.rejects(compiler.compile({ ...input, data: 'x'.repeat(1 << 20) }), {
  code: 'LIMIT_EXCEEDED',
})
const success = await measure('dict')
const closing = Promise.allSettled([compiler.compile(slow), compiler.compile(input)])
await delay(100)
await compiler.close()
assert.deepEqual(
  (await closing).map((r) => r.reason?.code),
  ['CLOSED', 'CLOSED'],
)
assert.deepEqual(await readdir('/tmp/verluma-typst-' + process.getuid()), [])
const names = await Promise.all(
  (await readdir('/proc'))
    .filter((f) => /^\d+$/.test(f))
    .map((p) => readFile('/proc/' + p + '/comm', 'utf8').catch(() => '')),
)
assert.ok(!names.includes('typst\n'))
assert.match(await readFile('/sys/fs/cgroup/memory.events', 'utf8'), /^oom_kill 0$/m)
console.log('超时、超限、恢复、关机与清理通过', success, '峰值 MiB', await peak())
