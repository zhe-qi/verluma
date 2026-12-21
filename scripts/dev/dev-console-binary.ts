import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { consoleProtocol } from '../../libs/runtime/src/dev-channel.ts'

export const consoleVersion = '0.1.0'
const executable = process.platform === 'win32' ? 'verluma-dev-console.exe' : 'verluma-dev-console'
const platform = `${process.platform}-${process.arch}`
const workspace = resolve(import.meta.dirname, '../..')
const folder = join('dev-console', consoleVersion, platform)
const local = join(workspace, '.cache', folder)
const shared = join(homedir(), '.verluma', folder)

function compatible(path: string) {
  const run = spawnSync(path, ['--protocol-version'], {
    timeout: 1500,
    maxBuffer: 1024,
    encoding: 'utf8',
    windowsHide: true,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return run.status === 0 && run.stdout.trim() === String(consoleProtocol)
}

export function consoleExecutable() {
  const override = process.env.VERLUMA_DEV_CONSOLE_BIN
  if (override) {
    return compatible(resolve(override)) ? resolve(override) : undefined
  }
  for (const dir of [local, shared]) {
    const path = join(dir, executable)
    if (!existsSync(path) || !existsSync(path + '.sha256')) {
      continue
    }
    const expected = readFileSync(path + '.sha256', 'utf8').trim()
    if (digest(readFileSync(path)) === expected && compatible(path)) {
      return path
    }
  }
  const sourceBuild = join(workspace, 'tools/dev-console/target/release', executable)
  return existsSync(sourceBuild) && compatible(sourceBuild) ? sourceBuild : undefined
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

// 只有维护者打包时读取 Cargo 元数据。依赖升级后缺少声明文件就停止打包，留给人工核对。
function collectNotices() {
  const cwd = join(workspace, 'tools/dev-console')
  const host = execFileSync('rustc', ['--print', 'host-tuple'], { cwd, encoding: 'utf8' }).trim()
  const metadata = execFileSync(
    'cargo',
    ['metadata', '--locked', '--format-version', '1', '--filter-platform', host],
    { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  )
  const { packages } = JSON.parse(metadata) as {
    packages: { name: string; version: string; license: string; manifest_path: string }[]
  }
  const notices: string[] = []
  for (const pkg of packages) {
    if (pkg.name === 'verluma-dev-console') {
      continue
    }
    const dir = dirname(pkg.manifest_path)
    const files = readdirSync(dir, { withFileTypes: true }).filter(
      (file) => file.isFile() && /^(licen[sc]e|notice|copying|copyright)/i.test(file.name),
    )
    if (!pkg.license || !files.length) {
      throw new Error(`请人工检查 ${pkg.name} 的许可证`)
    }
    notices.push(`# ${pkg.name} ${pkg.version} (${pkg.license})`)
    for (const file of files) {
      notices.push(file.name, readFileSync(join(dir, file.name), 'utf8'))
    }
  }
  return notices.join('\n\n')
}

// 仅 setup 和显式安装可联网。普通启动只检查本地缓存和协议。
export async function ensureConsole(): Promise<string> {
  const installed = consoleExecutable()
  if (installed) {
    return installed
  }
  if (process.env.VERLUMA_DEV_CONSOLE_BIN) {
    throw new Error('VERLUMA_DEV_CONSOLE_BIN 指定的文件不可用或协议不兼容')
  }
  const packed = join(workspace, 'dist', folder, executable)
  if (existsSync(packed)) {
    return installConsole(packed, readFileSync(packed + '.sha256', 'utf8').trim(), local)
  }
  if (process.env.VERLUMA_DEV_CONSOLE_OFFLINE === '1') {
    throw new Error(`离线模式下未找到开发终端，请提供 ${packed} 及其 .sha256 文件`)
  }
  if (!/^(linux|darwin|win32)-(arm64|x64)$/.test(platform)) {
    throw new Error(`暂无 ${platform} 的开发终端预编译包`)
  }
  const release = `https://github.com/zhe-qi/verluma/releases/download/dev-console-v${consoleVersion}`
  const signal = AbortSignal.timeout(15_000)
  async function asset(name: string) {
    const response = await fetch(`${release}/${platform}-${name}`, { signal })
    if (!response.ok) {
      throw new Error(
        `下载开发终端 ${consoleVersion} (${platform}) 的 ${name} 失败，HTTP ${response.status}`,
      )
    }
    return response
  }
  const hash = (await (await asset(executable + '.sha256')).text()).trim()
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('开发终端校验文件格式错误')
  }
  const [binary, license, notices] = await Promise.all([
    asset(executable).then((r) => r.bytes()),
    asset('LICENSE').then((r) => r.bytes()),
    asset('THIRD-PARTY.txt').then((r) => r.bytes()),
  ])
  const path = installBytes(binary, hash, local)
  writeFileSync(join(local, 'LICENSE'), license)
  writeFileSync(join(local, 'THIRD-PARTY.txt'), notices)
  return path
}

export function installConsole(file: string, expected: string, directory: string) {
  return installBytes(readFileSync(file), expected, directory)
}

function installBytes(bytes: Uint8Array, expected: string, directory: string) {
  if (digest(bytes) !== expected) {
    throw new Error('开发终端 SHA-256 不匹配')
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, executable)
  const temp = join(directory, randomUUID() + (process.platform === 'win32' ? '.exe' : ''))
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o700 })
    if (!compatible(temp)) {
      throw new Error('开发终端平台或协议不匹配')
    }
    writeFileSync(temp + '.sha256', expected + '\n', { flag: 'wx' })
    renameSync(temp, path)
    renameSync(temp + '.sha256', path + '.sha256')
  } finally {
    rmSync(temp, { force: true })
    rmSync(temp + '.sha256', { force: true })
  }
  return path
}

if (import.meta.main) {
  const [action, input, sha, scope] = process.argv.slice(2)
  if (action === 'pack') {
    const file = join(workspace, 'tools/dev-console/target/release', executable)
    const manifest = readFileSync(join(workspace, 'tools/dev-console/Cargo.toml'), 'utf8')
    if (!manifest.includes(`\nversion = "${consoleVersion}"\n`)) {
      throw new Error('版本号不一致')
    }
    const notices = collectNotices()
    const hash = digest(readFileSync(file))
    const path = installConsole(file, hash, join(workspace, 'dist', folder))
    copyFileSync(join(workspace, 'LICENSE'), join(dirname(path), 'LICENSE'))
    writeFileSync(join(dirname(path), 'THIRD-PARTY.txt'), notices)
    console.log(`${platform} ${consoleVersion} SHA-256 ${hash}  ${dirname(path)}`)
  } else if (action === 'install' && input && sha && (!scope || scope === '--shared')) {
    console.log('开发终端已安装', installConsole(input, sha, scope ? shared : local))
  } else {
    throw new Error(
      '用法：node scripts/dev/dev-console-binary.ts install <本机二进制> <SHA-256> [--shared]',
    )
  }
}
