import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const test = process.argv.includes('--test')
const root = fileURLToPath(new URL('..', import.meta.url))
const env = { ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOWORK: 'off' }
const go = (args) => run('go', args, { cwd: join(root, 'go'), env })
const { stdout } = await go([
  'env',
  '-json',
  'GOVERSION',
  'GOOS',
  'GOARCH',
  'GOHOSTOS',
  'GOHOSTARCH',
])
const { GOVERSION, GOOS, GOARCH, GOHOSTOS, GOHOSTARCH } = JSON.parse(stdout)
if (GOVERSION !== 'go1.27.5') {
  throw new Error('请安装 Go 1.27.5 后重新构建 Excelize')
}
const platform = { linux: 'linux', darwin: 'darwin', windows: 'win32' }[GOOS]
const arch = { amd64: 'x64', arm64: 'arm64' }[GOARCH]
if (!platform || !arch) {
  throw new Error('不支持的 Excelize 构建目标')
}
const name = GOOS === 'windows' ? 'verluma-excelize.exe' : 'verluma-excelize'
const target = join(root, 'bin', `${platform}-${arch}`, name)
const temporary = `${target}.${process.pid}.tmp`
// 交叉编译时校验工具在宿主执行，只有最终产物使用目标平台。
Object.assign(env, { GOOS: GOHOSTOS, GOARCH: GOHOSTARCH, TARGET_GOOS: GOOS, TARGET_GOARCH: GOARCH })
if (test) {
  if (GOOS !== GOHOSTOS || GOARCH !== GOHOSTARCH) {
    throw new Error('Excelize 运行验收必须在目标平台执行')
  }
  const result = await go(['run', './cmd/checked', 'test', './...'])
  process.stdout.write(result.stdout)
}
await mkdir(dirname(target), { recursive: true })
try {
  await go([
    'run',
    './cmd/checked',
    'build',
    '-trimpath',
    '-buildvcs=false',
    '-o',
    temporary,
    './cmd/verluma-excelize',
  ])
  await access(temporary, constants.X_OK)
  await rename(temporary, target)
} finally {
  await rm(temporary, { force: true })
}
if (test) {
  // 必须执行本次构建的文件，不能借用外部环境中已有的可执行程序。
  process.env.EXCELIZE_BIN_PATH = target
  await import('./check.mjs')
}
