import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { Rolldown } from 'vite-plus/pack'

import { createCsvPool } from '../src/index.ts'
import { maxPages } from '../src/protocol.ts'

const root = resolve(import.meta.dirname, '..')
const cwd = resolve(root, 'rust')
const toolchain = '1.92.0'
const target = 'wasm32-unknown-unknown'
const run = promisify(execFile)
const { stdout: rust } = await run('rustc', ['--version'], { cwd, encoding: 'utf8' })
if (rust.split(' ')[1] !== toolchain) {
  throw new Error('请切换 Rust 工具链至 ' + toolchain)
}
await run('cargo', ['build', '--locked', '--release', '--target', target], {
  cwd,
  env: {
    ...process.env,
    CARGO_TARGET_DIR: resolve(cwd, 'target'),
    CARGO_ENCODED_RUSTFLAGS:
      '-Ctarget-feature=+simd128\x1f-Clink-arg=--max-memory=' + maxPages * 65536,
  },
})
const dist = resolve(root, 'dist')
await mkdir(dist, { recursive: true })
const staged = await mkdtemp(resolve(dist, 'build-'))
const worker = 'csv-worker.mjs'
const wasm = 'csv.wasm'
try {
  await copyFile(resolve(cwd, 'target', target, 'release/verluma_csv.wasm'), resolve(staged, wasm))
  const bundle = await Rolldown.rolldown({
    input: fileURLToPath(new URL('../src/worker.ts', import.meta.url)),
    platform: 'node',
  })
  try {
    const { output } = await bundle.write({ file: resolve(staged, worker), format: 'esm' })
    assert.equal(output.length, 1)
    assert.ok(output[0].imports.every((specifier) => specifier.startsWith('node:')))
  } finally {
    await bundle.close()
  }
  const pool = await createCsvPool({
    assetDir: staged,
    size: 1,
    maxQueue: 0,
    queueTimeoutMs: 1000,
    shutdownTimeoutMs: 1000,
  })
  try {
    const options = {
      signal: new AbortController().signal,
      timeoutMs: 5000,
      limits: { maxBytes: 256, maxColumns: 2, maxRecordBytes: 64, maxFieldBytes: 32, maxCells: 8 },
      batch: { maxRows: 1, targetBytes: 32, maxInFlightBytes: 128 },
    }
    async function* sample() {
      yield ['=1', '中,"文']
    }
    const bytes = pool.writeCsv(['甲', '乙'], sample(), options)
    const iterator = bytes[Symbol.asyncIterator]()
    const header = await iterator.next()
    const row = await iterator.next()
    assert.deepEqual(Buffer.from(header.value), Buffer.from('\uFEFF甲,乙\r\n'))
    assert.deepEqual(Buffer.from(row.value), Buffer.from(`'=1,"中,""文"\r\n`))
    assert.equal((await iterator.next()).done, true)
    async function* chunks() {
      yield header.value
      yield row.value
    }
    const events = pool.readCsv(chunks(), options)[Symbol.asyncIterator]()
    assert.deepEqual((await events.next()).value, { kind: 'header', fields: ['甲', '乙'] })
    assert.deepEqual((await events.next()).value, {
      kind: 'rows',
      rows: [{ ordinal: 1, line: 2, fields: ["'=1", '中,"文'] }],
    })
    assert.equal((await events.next()).done, true)
  } finally {
    await pool.close()
  }
  await Promise.all(
    [wasm, worker].map(async (file) => {
      await rename(resolve(staged, file), resolve(dist, file))
      process.stdout.write(file + ' ' + (await stat(resolve(dist, file))).size + ' B\n')
    }),
  )
} finally {
  await rm(staged, { recursive: true, force: true })
}
