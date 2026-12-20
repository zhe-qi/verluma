import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { fixture, load } from './core.mjs'

const [engine, size, profile] = process.argv.slice(2)
const engines = ['node', 'napi', 'wasm', 'napi-json']
// 串行执行，避免不同样本互相争用 CPU。
function serial(items, run) {
  return items.reduce(async (previous, item) => {
    await previous
    await run(item)
  }, Promise.resolve())
}
if (!engine) {
  const cases = [
    [2000, 'short'],
    [5000, 'short'],
    [50000, 'short'],
    [2000, 'long'],
  ]
  await serial(
    cases.flatMap(([n, kind]) => engines.map((name) => [name, String(n), kind])),
    async (args) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        '--expose-gc',
        fileURLToPath(import.meta.url),
        ...args,
      ])
      process.stdout.write(stdout)
    },
  )
  process.exit(0)
}
const data = fixture(size, profile)
const { headers, rows, input } = data
const { read, write: encode, baseline, bytes, sum } = await load(engine)
const write = () => encode(data)
const expected = await baseline(input)
assert.deepEqual(expected.headers, headers)
assert.equal(expected.rows.length, rows.length)
const jobs = {
  read: () => read(input),
  write,
  sum: () => (engine === 'node' ? baseline(input).then(sum) : Number(bytes(input, 2).toString())),
}
assert.deepEqual(await jobs.read(), expected)
assert.deepEqual(Buffer.from(write()), input)
assert.equal(await jobs.sum(), sum(expected))
const mismatches = []
if (size === '2000' && profile === 'short') {
  await serial(
    Object.entries({
      blank: 'a,b\r\n\r\n1,2',
      quote: 'a,b\n"bad,2',
      short: 'a,b\n1',
      nul: 'a,b\n1,\0',
      multiline: 'a,b\r\n"x\r\ny",1\r\nz,2',
    }),
    async ([label, str]) => {
      const b = Buffer.from(str)
      const capture = async (fn) => {
        try {
          return await fn(b)
        } catch {
          return null
        }
      }
      try {
        assert.deepEqual(await capture(read), await capture(baseline))
      } catch {
        mismatches.push(label)
      }
    },
  )
}
const samples = {}
await serial(Object.entries(jobs), async ([key, fn]) => {
  await fn()
  await fn()
  const times = []
  await serial(Array.from({ length: 7 }), async () => {
    global.gc()
    const start = performance.now()
    await fn()
    times.push(Number((performance.now() - start).toFixed(3)))
  })
  samples[key] = times
})
const median = Object.fromEntries(
  Object.entries(samples).map(([k, v]) => [k, v.toSorted((a, b) => a - b)[3]]),
)
process.stdout.write(
  JSON.stringify({
    engine,
    size: Number(size),
    profile,
    bytes: input.length,
    median,
    mismatches,
    samples,
  }) + '\n',
)
