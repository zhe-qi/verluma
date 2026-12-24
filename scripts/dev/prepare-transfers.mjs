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
const excel = 'verluma-excelize' + (process.platform === 'win32' ? '.exe' : '')
const sources = [
  'libs/excelize/go/**/*.{go,mod,sum}',
  'libs/excelize/scripts/build.mjs',
  'libs/csv/rust/src/**/*.rs',
  'libs/csv/rust/Cargo.{toml,lock}',
  'libs/csv/scripts/build.mjs',
  'libs/csv/src/{worker,wasm,protocol,types,frame}.ts',
]
const files = globSync(sources, { cwd: root })
  .map((file) => file.replaceAll('\\', '/'))
  .sort()
const hash = createHash('sha256')
for (const file of files) {
  hash
    .update(file)
    .update('\0')
    .update(readFileSync(resolve(root, file), 'utf8').replaceAll('\r\n', '\n'))
    .update('\0')
}
const tag = 'transfers-' + hash.digest('hex').slice(0, 20)
const packed = resolve(root, 'dist/transfers', tag)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

function download(name) {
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

function prepare(pkg, assets) {
  const newest = Math.max(
    ...files
      .filter((f) => f.startsWith('libs/' + pkg + '/'))
      .map((f) => statSync(resolve(root, f)).mtimeMs),
  )
  const entries = Object.entries(assets).map(([name, file]) => [name, resolve(root, file)])
  if (entries.every(([, file]) => existsSync(file) && statSync(file).mtimeMs >= newest)) {
    return
  }
  let pending
  try {
    pending = entries.map(([name, file]) => {
      const expected = download(name + '.sha256')
        .toString()
        .trim()
      const bytes = download(name)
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

if (process.argv.includes('--pack')) {
  mkdirSync(packed, { recursive: true })
  function pack(name, file) {
    const bytes = readFileSync(resolve(root, file))
    writeFileSync(resolve(packed, name), bytes)
    writeFileSync(resolve(packed, name + '.sha256'), sha(bytes) + '\n')
  }
  for (const target of [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-arm64',
    'win32-x64',
  ]) {
    const name = 'verluma-excelize' + (target.startsWith('win32') ? '.exe' : '')
    pack(target + '-' + name, 'libs/excelize/bin/' + target + '/' + name)
  }
  for (const file of ['csv.wasm', 'csv-worker.mjs']) {
    pack(file, 'libs/csv/dist/' + file)
  }
  for (const pkg of ['excelize', 'csv']) {
    pack(pkg + '-LICENSES.md', 'libs/' + pkg + '/LICENSES.md')
  }
  console.log(tag)
} else {
  if (!process.env.EXCELIZE_BIN_PATH) {
    prepare('excelize', {
      [platform + '-' + excel]: 'libs/excelize/bin/' + platform + '/' + excel,
    })
  }
  if (!process.env.VERLUMA_CSV_ASSET_DIR) {
    prepare('csv', {
      'csv.wasm': 'libs/csv/dist/csv.wasm',
      'csv-worker.mjs': 'libs/csv/dist/csv-worker.mjs',
    })
  }
}
