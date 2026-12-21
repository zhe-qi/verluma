import { constants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

import { maxPages, wasmRuntime } from './protocol.ts'
import { CsvError, type CsvPoolOptions } from './types.ts'

async function locate(assetDir?: string) {
  const configured = assetDir ?? process.env.VERLUMA_CSV_ASSET_DIR
  if (configured !== undefined) {
    if (!isAbsolute(configured)) {
      throw new CsvError('INVALID_CONFIG')
    }
    return { dir: configured }
  }
  if (
    process.env.NODE_ENV !== 'development' &&
    process.env.NODE_ENV !== 'test' &&
    process.env.VITEST !== 'true'
  ) {
    return { dir: '/app/apps/api/dist/csv' }
  }
  let root = process.cwd()
  for (;;) {
    const pkg = join(root, 'libs/csv')
    if (
      // oxlint-disable-next-line no-await-in-loop -- 按最近工作区逐级查找
      await access(join(root, 'pnpm-workspace.yaml')).then(
        () => true,
        () => false,
      )
    ) {
      // oxlint-disable-next-line no-await-in-loop -- 仅核验命中的包
      const manifest = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
      if (manifest.name === '@verluma/csv') {
        return { dir: join(pkg, 'dist'), pkg }
      }
    }
    if (dirname(root) === root) {
      throw new CsvError('BINARY_MISSING')
    }
    root = dirname(root)
  }
}

async function checkFresh(pkg: string, built: number) {
  const sources = [
    'scripts/build.mjs',
    'rust/Cargo.toml',
    'rust/Cargo.lock',
    ...['worker', 'wasm', 'protocol', 'types', 'frame'].map((name) => 'src/' + name + '.ts'),
  ]
  for (const name of await readdir(join(pkg, 'rust/src'), { recursive: true })) {
    if (name.endsWith('.rs')) {
      sources.push(join('rust/src', name))
    }
  }
  if (
    (await Promise.all(sources.map((file) => stat(join(pkg, file))))).some(
      (file) => file.mtimeMs > built,
    )
  ) {
    throw new CsvError('BINARY_MISSING')
  }
}

// Module.exports 不提供线性内存的页数限制。模块通过引擎验证后再检查 memory section。
function verifyMemory(bytes: Uint8Array) {
  let position = 8
  function unsigned() {
    let value = 0
    for (let shift = 0; shift <= 28; shift += 7) {
      const b = bytes[position++]
      if (b === undefined) {
        break
      }
      value += (b & 127) * 2 ** shift
      if (b < 128) {
        return value
      }
    }
    throw new CsvError('PROTOCOL_ERROR')
  }
  while (position < bytes.length) {
    const section = bytes[position++]
    const length = unsigned()
    if (section === 5) {
      if (
        unsigned() === 1 &&
        unsigned() === 1 &&
        unsigned() <= maxPages &&
        unsigned() === maxPages
      ) {
        return
      }
      break
    }
    position += length
  }
  throw new CsvError('PROTOCOL_ERROR')
}

export async function loadAssets({ assetDir }: CsvPoolOptions) {
  let workerPath: string
  let bytes: Uint8Array
  try {
    const { dir, pkg } = await locate(assetDir)
    workerPath = join(dir, 'csv-worker.mjs')
    const wasmPath = join(dir, 'csv.wasm')
    await access(workerPath, constants.R_OK)
    const [worker, wasm] = await Promise.all([stat(workerPath), stat(wasmPath)])
    if (!worker.isFile() || !wasm.isFile()) {
      throw new CsvError('BINARY_MISSING')
    }
    if (pkg) {
      await checkFresh(pkg, Math.min(worker.mtimeMs, wasm.mtimeMs))
    }
    bytes = await readFile(wasmPath)
  } catch (error) {
    if (error instanceof CsvError) {
      throw error
    }
    throw new CsvError('BINARY_MISSING')
  }
  try {
    const module = await wasmRuntime.compile(bytes)
    verifyMemory(bytes)
    const expected = new Set([
      'version',
      'start',
      'reserve',
      'push',
      'finish',
      'abort',
      'consumed',
      'output',
      'length',
      'ordinal',
      'line',
      'column',
    ])
    let memory = false
    for (const { kind, name } of wasmRuntime.Module.exports(module)) {
      if (kind === 'function' && expected.delete(name)) {
        continue
      }
      if (kind === 'global' && (name === '__data_end' || name === '__heap_base')) {
        continue
      }
      if (kind === 'memory' && name === 'memory') {
        memory = true
      } else {
        throw new CsvError('PROTOCOL_ERROR')
      }
    }
    if (!memory || expected.size || wasmRuntime.Module.imports(module).length) {
      throw new CsvError('PROTOCOL_ERROR')
    }
    return { workerPath, module }
  } catch {
    throw new CsvError('PROTOCOL_ERROR')
  }
}
