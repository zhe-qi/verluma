import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker, parentPort, workerData } from 'node:worker_threads'

import { fixture, load } from './core.mjs'

const [engine, job, size, profile, mode] = process.argv.slice(2)
const round = (x) => Number(x.toFixed(2))
const rss = () => round(process.resourceUsage().maxRSS / 1024)
async function serial(items, run) {
  await items.reduce(async (prev, item) => {
    await prev
    await run(item)
  }, Promise.resolve())
}
function execute(api, name, action, payload) {
  if (action === 'write') {
    return api.write(payload)
  }
  if (action === 'sum') {
    return name === 'node'
      ? api.baseline(payload).then(api.sum)
      : Number(api.bytes(payload, 2).toString())
  }
  return api.read(payload)
}
if (parentPort) {
  const port = parentPort
  const api = await load(workerData.engine)
  async function respond(payload) {
    port.postMessage(await execute(api, workerData.engine, workerData.job, payload))
  }
  port.on('message', (payload) => {
    respond(payload).catch((error) => {
      setImmediate(() => {
        throw error
      })
    })
  })
  port.postMessage('ready')
} else if (!engine || engine === 'stats') {
  const cases =
    engine === 'stats'
      ? [['sum', '50000', 'short']]
      : [
          ['read', '2000', 'short'],
          ['write', '5000', 'short'],
          ['read', '50000', 'short'],
          ['write', '50000', 'short'],
          ['read', '2000', 'long'],
        ]
  await serial(cases, async (spec) => {
    await serial(['single', 'burst', 'pool'], async (variant) => {
      await serial(['node', 'napi', 'wasm', 'napi-json'], async (name) => {
        const { stdout } = await promisify(execFile)(process.execPath, [
          '--expose-gc',
          fileURLToPath(import.meta.url),
          name,
          ...spec,
          variant,
        ])
        process.stdout.write(stdout)
      })
    })
  })
} else {
  const count = mode === 'single' ? 1 : 4
  const { input, headers, rows, matrix } = fixture(size, profile)
  if (job === 'read') {
    for (const row of rows) {
      if (row[7] === ' =1+2') {
        row[7] = "' =1+2"
      }
    }
  }
  const payload = job === 'write' ? { headers, rows, matrix } : input
  const expectedSum = rows.reduce((acc, r) => acc + (r[1] === '启用' ? Number(r[0]) : 0), 0)
  const api = mode === 'pool' ? null : await load(engine)
  const workers = await Promise.all(
    Array.from({ length: api ? 0 : 2 }, async () => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { engine, job } })
      await once(worker, 'message')
      return worker
    }),
  )
  async function task(index) {
    if (api) {
      return execute(api, engine, job, payload)
    }
    const worker = workers[index % 2]
    const done = once(worker, 'message')
    worker.postMessage(payload)
    return (await done)[0]
  }
  async function wave() {
    const out = Array(count)
    await Promise.all(
      Array.from({ length: api ? count : 2 }, async (_, i) => {
        out[i] = await task(i)
        if (!api) {
          out[i + 2] = await task(i)
        }
      }),
    )
    return out
  }
  const startPeak = rss()
  function check(results, full) {
    for (const result of results) {
      if (job === 'sum') {
        assert.equal(result, expectedSum)
      } else if (job === 'read') {
        assert.equal(result.rows.length, rows.length)
        assert.equal(result.rowNumbers.length, rows.length)
        if (full) {
          assert.deepEqual(result.headers, headers)
          assert.deepEqual(result.rows, rows)
        }
      } else {
        assert.equal(result.byteLength, input.length)
        if (full) {
          assert.equal(input.compare(result), 0)
        }
      }
    }
  }
  check(await wave(), true)
  check(await wave(), false)
  global.gc()
  await pause(15)
  const warmPeak = rss()
  const times = [],
    lags = []
  await serial(Array.from({ length: 5 }), async () => {
    await pause(8)
    let last = performance.now(),
      lag = 0
    function tick() {
      const now = performance.now()
      lag = Math.max(lag, now - last - 2)
      last = now
    }
    const timer = setInterval(tick, 2)
    const t = performance.now()
    const results = await wave()
    times.push(round(performance.now() - t))
    tick()
    clearInterval(timer)
    lags.push(round(lag))
    check(results, false)
  })
  const peak = rss()
  const median = (arr) => arr.toSorted((a, b) => a - b)[2]
  const ms = median(times)
  process.stdout.write(
    JSON.stringify({
      engine,
      job,
      size: Number(size),
      profile,
      mode,
      count,
      ms,
      perSec: round((count * 1000) / ms),
      lag: median(lags),
      peak,
      startPeak,
      warmPeak,
      times,
      lags,
    }) + '\n',
  )
  await Promise.all(workers.map((w) => w.terminate()))
}
