import { execFile } from 'node:child_process'
import { copyFile, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { expect, test } from 'vitest'

import { createCsvPool } from './index.ts'

const dist = resolve(import.meta.dirname, '../dist')
const config = { size: 1, maxQueue: 0, queueTimeoutMs: 1000, shutdownTimeoutMs: 100 }

test('显式路径不能回退，缺失、截断、版本错误必须在首次任务前失败', async () => {
  await using dir = await mkdtempDisposable(join(dist, 'invalid-'))
  const options = { ...config, assetDir: dir.path }
  await expect(createCsvPool({ ...config, assetDir: 'dist' })).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
  })
  await expect(createCsvPool(options)).rejects.toMatchObject({ code: 'BINARY_MISSING' })
  const worker = join(dir.path, 'csv-worker.mjs')
  const wasm = join(dir.path, 'csv.wasm')
  await copyFile(join(dist, 'csv-worker.mjs'), worker)
  await expect(createCsvPool(options)).rejects.toMatchObject({ code: 'BINARY_MISSING' })
  const real = await readFile(join(dist, 'csv.wasm'))
  await writeFile(wasm, real.subarray(0, real.length - 1))
  await expect(createCsvPool(options)).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
  await writeFile(wasm, real)
  await writeFile(
    worker,
    "import { parentPort } from 'node:worker_threads'\nparentPort.postMessage({ v: 99, kind: 'ready' })",
  )
  await expect(createCsvPool(options)).rejects.toMatchObject({ code: 'PROTOCOL_ERROR' })
})

test('生产工作目录与源码无关，只复制两个产物即可启动线程', async () => {
  await using dir = await mkdtempDisposable(join(dist, 'standalone-'))
  await Promise.all(
    ['csv-worker.mjs', 'csv.wasm'].map((name) => copyFile(join(dist, name), join(dir.path, name))),
  )
  const entry = pathToFileURL(resolve(import.meta.dirname, 'index.ts')).href
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'import {createCsvPool} from ' +
        JSON.stringify(entry) +
        ';const pool=await createCsvPool(' +
        JSON.stringify(config) +
        ');await pool.close()',
    ],
    { cwd: dir.path, env: { NODE_ENV: 'production', VERLUMA_CSV_ASSET_DIR: dir.path } },
  )
  expect(stdout + stderr).toBe('')
})
