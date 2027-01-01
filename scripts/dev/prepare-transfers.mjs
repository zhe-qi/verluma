import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

const root = resolve(import.meta.dirname, '../..')
const platform = process.platform + '-' + process.arch
const sources = {
  excelize: ['go/**/*.{go,mod,sum}', 'src/protocol.ts'],
  csv: ['rust/src/**/*.rs', 'rust/Cargo.{toml,lock}', 'src/{worker,wasm,protocol,types,frame}.ts'],
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

function download(packed, tag, name) {
  const local = resolve(packed, name)
  if (existsSync(local)) {
    return readFileSync(local)
  }
  if (process.env.VERLUMA_TRANSFERS_OFFLINE === '1') {
    throw new Error('离线目录缺少 ' + local)
  }
  return execFileSync(
    'curl',
    [
      '--disable',
      '-fsSL',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--retry',
      '2',
      '--max-time',
      '45',
      '--max-filesize',
      '33554432',
      'https://github.com/zhe-qi/verluma/releases/download/' + tag + '/' + name,
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  )
}

function prepare(pkg, assets, files, tag, packed) {
  const newest = Math.max(...files.map((f) => statSync(f).mtimeMs))
  const entries = Object.entries(assets)
  if (entries.every(([, file]) => existsSync(file) && statSync(file).mtimeMs >= newest)) {
    return
  }
  let pending
  try {
    pending = entries.map(([name, file]) => {
      const expected = download(packed, tag, name + '.sha256')
        .toString()
        .trim()
      const bytes = download(packed, tag, name)
      if (sha(bytes) !== expected) {
        throw new Error(name + ' SHA-256 校验失败')
      }
      return { file, bytes }
    })
  } catch (error) {
    console.warn('无法获取预编译文件，尝试从源码构建 ' + pkg + '。', error.message)
    execFileSync(process.execPath, [resolve(root, 'libs', pkg, 'scripts/build.mjs')], {
      stdio: 'inherit',
    })
    return
  }
  for (const { file, bytes } of pending) {
    mkdirSync(dirname(file), { recursive: true })
    const temp = file + '.' + randomUUID()
    try {
      writeFileSync(temp, bytes, { flag: 'wx', mode: pkg === 'excelize' ? 0o700 : 0o600 })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  }
}

const packing = process.argv.includes('--pack')
for (const [pkg, patterns] of Object.entries(sources)) {
  const dir = resolve(root, 'libs', pkg)
  if (!existsSync(resolve(dir, 'scripts/build.mjs'))) {
    continue
  }
  if (
    !packing &&
    (pkg === 'csv' ? process.env.VERLUMA_CSV_ASSET_DIR : process.env.EXCELIZE_BIN_PATH)
  ) {
    continue
  }
  // 每个组件独立发布；派生工程不含另一组件的源码，必须能算出同一标签。
  const files = globSync([...patterns, 'scripts/build.mjs', 'LICENSES.md'], { cwd: dir })
    .map((file) => file.replaceAll('\\', '/'))
    .sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash
      .update(file)
      .update('\0')
      .update(readFileSync(resolve(dir, file), 'utf8').replaceAll('\r\n', '\n'))
      .update('\0')
  }
  const tag = 'transfers-' + pkg + '-' + hash.digest('hex').slice(0, 20)
  const packed = resolve(root, 'dist/transfers', tag)
  const assets = {}
  if (pkg === 'excelize') {
    for (const target of packing
      ? ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']
      : [platform]) {
      const name = 'verluma-excelize' + (target.startsWith('win32') ? '.exe' : '')
      assets[target + '-' + name] = resolve(dir, 'bin', target, name)
    }
  } else {
    for (const file of ['csv.wasm', 'csv-worker.mjs']) {
      assets[file] = resolve(dir, 'dist', file)
    }
  }
  if (packing) {
    mkdirSync(packed, { recursive: true })
    assets[pkg + '-LICENSES.md'] = resolve(dir, 'LICENSES.md')
    for (const [name, file] of Object.entries(assets)) {
      const bytes = readFileSync(file)
      writeFileSync(resolve(packed, name), bytes)
      writeFileSync(resolve(packed, name + '.sha256'), sha(bytes) + '\n')
    }
    console.log(tag)
  } else {
    prepare(
      pkg,
      assets,
      files.map((file) => resolve(dir, file)),
      tag,
      packed,
    )
  }
}
