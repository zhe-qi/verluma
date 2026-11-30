#!/usr/bin/env node
/**
 * Cloudflare 免费临时隧道（TryCloudflare）：把管理台 dev server 暴露成公网 HTTPS 地址，
 * 方便让外部同学试用。无需 Cloudflare 账号，也无需自备域名。
 *
 * 用法：
 *   pnpm dev:admin                 # 终端 A：先启动管理台（默认 5173）
 *   pnpm tunnel                    # 终端 B：启动隧道并打印公网地址
 *   pnpm tunnel -- --preview       # 生产构建 + vite preview（默认 4173）后再起隧道，加载更快
 *   pnpm tunnel -- --port 5174     # 指定管理台端口
 *   pnpm tunnel -- --protocol http2  # 改用 HTTP/2 回源（QUIC 被限速时可试）
 *
 * 默认会自动把 .env 的 ADMIN_ORIGIN 改成隧道地址（重启 API 生效），退出时自动还原；
 * 加 --no-env 可关闭自动改写。
 *
 * 注意：临时隧道地址每次启动都会变化，且公网可直接访问；用完按 Ctrl+C 立即失效。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'

const rootDir = resolve(import.meta.dirname, '../..')
const { values } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: false,
  options: {
    port: { type: 'string' },
    preview: { type: 'boolean', default: false },
    protocol: { type: 'string' },
    'no-env': { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})

if (values.help) {
  console.log(`Cloudflare 免费临时隧道（TryCloudflare）

  pnpm tunnel                    使用 5173 端口的管理台 dev server
  pnpm tunnel -- --preview       生产构建 + vite preview（默认 4173）后再暴露，加载更快
  pnpm tunnel -- --port 5174     指定端口（preview 模式默认 4173）
  pnpm tunnel -- --protocol http2  隧道连接改用 http2（可选 http2 / quic / auto）
  pnpm tunnel -- --no-env        不自动改写 .env 的 ADMIN_ORIGIN
  pnpm tunnel -- --force         跳过管理台可用性探测

默认会把 .env 的 ADMIN_ORIGIN 改成隧道地址，退出（Ctrl+C）时自动还原。
`)
  process.exit(0)
}

const rawPort = values.port ?? process.env.ADMIN_PORT ?? (values.preview ? '4173' : '5173')
const port = Number.parseInt(rawPort, 10)
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error(`端口不合法：${rawPort}`)
  process.exit(1)
}

if (values.protocol && !['auto', 'http2', 'quic'].includes(values.protocol)) {
  console.error(`不支持的隧道协议：${values.protocol}（可选 auto / http2 / quic）`)
  process.exit(1)
}

const isWindows = process.platform === 'win32'

const cacheDir = join(rootDir, '.cache', 'cloudflared')
const binaryName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
const cachedBinary = join(cacheDir, binaryName)
const releaseBase = 'https://github.com/cloudflare/cloudflared/releases/latest/download'
const assetByPlatform = {
  'win32-x64': 'cloudflared-windows-amd64.exe',
  'win32-arm64': 'cloudflared-windows-arm64.exe',
  'linux-x64': 'cloudflared-linux-amd64',
  'linux-arm64': 'cloudflared-linux-arm64',
  'darwin-x64': 'cloudflared-darwin-amd64.tgz',
  'darwin-arm64': 'cloudflared-darwin-arm64.tgz',
}

function readVersion(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true })
  if (result.error || result.status !== 0) {
    return null
  }
  return `${result.stdout}${result.stderr}`.trim().split(/\r?\n/)[0] || null
}

async function download(url, destination) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || !response.body) {
    throw new Error(`下载 cloudflared 失败：HTTP ${response.status}`)
  }
  const tempPath = `${destination}.download`
  await pipeline(Readable.fromWeb(response.body), createWriteStream(tempPath))
  await rename(tempPath, destination)
  if (process.platform !== 'win32') {
    await chmod(destination, 0o755)
  }
}

async function ensureCloudflared() {
  const envPath = process.env.CLOUDFLARED_PATH
  if (envPath && existsSync(envPath) && readVersion(envPath)) {
    return envPath
  }
  if (readVersion('cloudflared')) {
    return 'cloudflared'
  }
  if (existsSync(cachedBinary) && readVersion(cachedBinary)) {
    return cachedBinary
  }

  const asset = assetByPlatform[`${process.platform}-${process.arch}`]
  if (!asset) {
    throw new Error(
      `暂不支持自动下载 ${process.platform}/${process.arch} 的 cloudflared，请手动安装后加入 PATH，或设置 CLOUDFLARED_PATH。`,
    )
  }

  console.log('未检测到 cloudflared，正在下载官方二进制（约 55 MB，仅首次需要）…')
  await mkdir(cacheDir, { recursive: true })
  const url = `${releaseBase}/${asset}`
  if (asset.endsWith('.tgz')) {
    const archive = join(cacheDir, asset)
    await download(url, archive)
    const tar = spawnSync('tar', ['-xzf', archive, '-C', cacheDir], {
      encoding: 'utf8',
      windowsHide: true,
    })
    await rm(archive, { force: true })
    if (tar.status !== 0) {
      throw new Error(
        `解压 cloudflared 失败：${tar.error?.message || (tar.stderr && tar.stderr.trim()) || '未知错误'}`,
      )
    }
  } else {
    await download(url, cachedBinary)
  }

  const version = readVersion(cachedBinary)
  if (!version) {
    throw new Error('cloudflared 下载后无法执行，请手动安装后重试。')
  }
  console.log(`cloudflared 已就绪：${version}`)
  return cachedBinary
}

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'manual' })
    return response.status < 500
  } catch {
    return false
  }
}

/**
 * Windows 上 `localhost` 常被解析成 `::1`，而 Vite 可能只监听其中一族地址；
 * 这里并行探测 IPv4 / 主机名 / IPv6，返回第一个可达的 host。
 */
async function probeAny(port, path = '/') {
  const candidates = ['127.0.0.1', '[::1]', 'localhost']
  const results = await Promise.all(
    candidates.map(async (host) => ({
      host,
      ok: await probe(`http://${host}:${port}${path}`),
    })),
  )
  return results.find((item) => item.ok)?.host ?? null
}

function killTree(child) {
  if (!child?.pid) {
    return
  }
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
}

async function waitForPort(port, attemptsLeft) {
  if (attemptsLeft <= 0) {
    return null
  }
  const host = await probeAny(port)
  if (host) {
    return host
  }
  await new Promise((resolveWait) => setTimeout(resolveWait, 500))
  return waitForPort(port, attemptsLeft - 1)
}

function startPreview(port) {
  const command = `pnpm --filter @verluma/admin run preview -- --host 127.0.0.1 --port ${port} --strictPort`
  return spawn(command, {
    cwd: rootDir,
    stdio: 'inherit',
    shell: true,
    detached: !isWindows,
    windowsHide: true,
  })
}

const envStatePath = join(rootDir, '.logs', 'tunnel-env-backup.json')
const DEFAULT_ADMIN_ORIGIN = 'http://localhost:5173'

function findAdminOriginIndex(lines) {
  return lines.findIndex((line) => line.startsWith('ADMIN_ORIGIN='))
}

// 历史遗留的隧道地址不是有效的“默认值”，还原时统一收敛到本地默认地址
function sanitizePreviousLine(line) {
  if (typeof line === 'string' && line.includes('trycloudflare.com')) {
    return `ADMIN_ORIGIN=${DEFAULT_ADMIN_ORIGIN}`
  }
  return line
}

async function healStaleTunnelOrigin() {
  const envPath = join(rootDir, '.env')
  let content
  try {
    content = await readFile(envPath, 'utf8')
  } catch {
    return false
  }
  const lines = content.split(/\r?\n/)
  const index = findAdminOriginIndex(lines)
  if (index < 0 || !lines[index].includes('trycloudflare.com')) {
    return false
  }
  lines[index] = `ADMIN_ORIGIN=${DEFAULT_ADMIN_ORIGIN}`
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  await writeFile(envPath, lines.join(eol), 'utf8')
  return true
}

async function applyAdminOrigin(publicUrl) {
  const envPath = join(rootDir, '.env')
  let content
  try {
    content = await readFile(envPath, 'utf8')
  } catch {
    console.warn('未找到 .env，跳过 ADMIN_ORIGIN 自动写入（可从 .env.example 复制）。')
    return false
  }

  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  const index = findAdminOriginIndex(lines)
  const previousLine = sanitizePreviousLine(index >= 0 ? lines[index] : null)
  const nextLine = `ADMIN_ORIGIN=${publicUrl}`
  if (index >= 0) {
    lines[index] = nextLine
  } else {
    lines.push(nextLine)
  }

  await mkdir(join(rootDir, '.logs'), { recursive: true })
  await writeFile(envPath, lines.join(eol), 'utf8')
  // 先落盘备份，进程被强杀时下次启动也能据此还原
  await writeFile(
    envStatePath,
    JSON.stringify({ previousLine, appliedUrl: publicUrl }, null, 2),
    'utf8',
  )
  return true
}

async function restoreAdminOrigin() {
  let state
  try {
    state = JSON.parse(await readFile(envStatePath, 'utf8'))
  } catch {
    return { status: 'none' }
  }

  const envPath = join(rootDir, '.env')
  let content
  try {
    content = await readFile(envPath, 'utf8')
  } catch {
    await rm(envStatePath, { force: true })
    return { status: 'none' }
  }

  if (!state || typeof state.appliedUrl !== 'string') {
    await rm(envStatePath, { force: true })
    return { status: 'none' }
  }

  const lines = content.split(/\r?\n/)
  const index = findAdminOriginIndex(lines)
  const currentLine = index >= 0 ? lines[index] : null
  if (currentLine !== `ADMIN_ORIGIN=${state.appliedUrl}`) {
    // 用户中途手动改过，避免覆盖其修改
    await rm(envStatePath, { force: true })
    return { status: 'skipped' }
  }

  const previousLine = sanitizePreviousLine(state.previousLine)
  if (typeof previousLine === 'string') {
    lines[index] = previousLine
  } else {
    lines.splice(index, 1)
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  await writeFile(envPath, lines.join(eol), 'utf8')
  await rm(envStatePath, { force: true })
  return {
    status: 'restored',
    value: typeof previousLine === 'string' ? previousLine.replace(/^ADMIN_ORIGIN=/, '') : null,
  }
}

function printReady(publicUrl, envUpdated) {
  const lines = [
    '',
    '============================================================',
    '  管理台公网地址（Cloudflare 临时隧道）',
    `  ${publicUrl}`,
    '============================================================',
    '',
  ]
  if (envUpdated) {
    lines.push('已自动把 .env 的 ADMIN_ORIGIN 改为本次地址，请重启 pnpm dev 使其生效。')
    lines.push('Ctrl+C 退出时会自动还原为原来的值。')
  } else {
    lines.push(`未改写 .env，请手动把 ADMIN_ORIGIN 改为：${publicUrl}`)
    lines.push('保存后重启 pnpm dev。')
  }
  lines.push(
    '',
    '提示：',
    '- 地址是临时的，本进程退出或 Ctrl+C 后立即失效。',
    '- 任何拿到链接的人都能访问登录页，请只连测试数据，用完及时关闭。',
    '',
  )
  console.log(lines.join('\n'))
}

async function main() {
  let closed = false
  let previewChild = null
  let tunnelChild = null
  let readyPromise = null

  const stopAll = () => {
    if (previewChild) {
      killTree(previewChild)
    }
    if (tunnelChild) {
      killTree(tunnelChild)
    }
  }

  const finish = async (code) => {
    stopAll()
    const readySucceeded = await readyPromise
    const result = await restoreAdminOrigin()
    if (result.status === 'restored') {
      const suffix = result.value ? ` 为 ${result.value}` : '（已移除该行）'
      console.log(`已还原 .env 的 ADMIN_ORIGIN${suffix}。`)
      console.log('如后端 API 仍在使用隧道地址，请重启 pnpm dev。')
    } else if (result.status === 'skipped') {
      console.warn('.env 的 ADMIN_ORIGIN 已被手动修改，未自动还原。')
    }
    process.exit(readySucceeded === false ? 1 : code)
  }

  // 上次进程被强杀（未走退出钩子）时，这里兜底还原残留的隧道地址
  const stale = await restoreAdminOrigin()
  if (stale.status === 'restored') {
    console.log(`检测到上次未正常退出的隧道，已还原 .env 的 ADMIN_ORIGIN。`)
  } else if (stale.status === 'skipped') {
    console.warn('检测到上次隧道残留状态，但 ADMIN_ORIGIN 已被手动修改，未覆盖。')
  }
  if (stale.status === 'none' && (await healStaleTunnelOrigin())) {
    console.log(`检测到 .env 残留的隧道地址，已还原为 ${DEFAULT_ADMIN_ORIGIN}。`)
  }

  let adminHost = null
  if (values.preview) {
    console.log('开始构建管理台生产产物…')
    const build = spawnSync('pnpm --filter @verluma/admin build', {
      cwd: rootDir,
      stdio: 'inherit',
      shell: true,
    })
    if (build.status !== 0) {
      console.error('管理台构建失败，已中止。')
      process.exit(1)
    }

    console.log(`启动 vite preview（http://127.0.0.1:${port}）…`)
    previewChild = startPreview(port)
    previewChild.on('exit', (code) => {
      if (closed) {
        return
      }
      closed = true
      console.error(`vite preview 已退出（code=${code}），关闭隧道。`)
      finish(code ?? 1).catch(reportFailure)
    })

    adminHost = await waitForPort(port, 120)
    if (!adminHost) {
      closed = true
      console.error('vite preview 在 60 秒内未就绪，已中止。')
      await finish(1)
    }
  } else {
    adminHost = await probeAny(port)
    if (!adminHost && !values.force) {
      console.error(
        `未检测到管理台 dev server：http://localhost:${port}（也已尝试 127.0.0.1 / ::1）`,
      )
      console.error('请先在另一个终端运行 pnpm dev:admin，或加 --force 跳过探测。')
      process.exit(1)
    }
  }

  const targetUrl = `http://${adminHost ?? 'localhost'}:${port}`

  if (!(await probeAny(3000, '/healthz'))) {
    console.warn('警告：未检测到后端 API（http://localhost:3000/healthz），登录与数据接口会失败。')
    console.warn('      如 API 端口不是 3000，请确认管理台 Vite proxy 的目标地址。')
  }

  const binary = await ensureCloudflared()
  console.log(`正在通过 Cloudflare 申请临时地址（转发 ${targetUrl}）…`)

  const tunnelArgs = ['tunnel', '--no-autoupdate', '--url', targetUrl]
  if (values.protocol) {
    tunnelArgs.push('--protocol', values.protocol)
  }
  const child = spawn(binary, tunnelArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  tunnelChild = child

  const urlPattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/
  let buffer = ''
  let ready = false
  let exitCode = null

  const onChunk = (chunk) => {
    const text = chunk.toString()
    buffer = `${buffer}${text}`.slice(-8000)
    if (!ready) {
      const match = buffer.match(urlPattern)
      if (match) {
        ready = true
        buffer = ''
        readyPromise = handleReady(match[0]).then(
          () => true,
          (error) => {
            console.error(`准备隧道地址失败：${error.message}`)
            stopAll()
            return false
          },
        )
        return
      }
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed && /error|failed|warn|ERR\b/i.test(trimmed)) {
        console.error(`[cloudflared] ${trimmed}`)
      }
    }
  }

  async function handleReady(publicUrl) {
    const outputDir = join(rootDir, '.logs')
    await mkdir(outputDir, { recursive: true })
    await writeFile(join(outputDir, 'tunnel-url.txt'), `${publicUrl}\n`, 'utf8')
    const envUpdated = values['no-env'] ? false : await applyAdminOrigin(publicUrl)
    printReady(publicUrl, envUpdated)
  }

  child.stdout.on('data', onChunk)
  child.stderr.on('data', onChunk)

  const hintTimer = setTimeout(() => {
    if (!ready) {
      console.warn('超过 25 秒仍未拿到隧道地址，可能是网络无法访问 Cloudflare 边缘节点。')
      console.warn('请检查代理/VPN 后重试。')
    }
  }, 25_000)

  const shutdown = async (signal) => {
    if (closed) {
      return
    }
    closed = true
    clearTimeout(hintTimer)
    console.log(`\n收到 ${signal}，正在关闭隧道…`)
    await finish(exitCode ?? 0)
  }

  process.on('SIGINT', () => {
    shutdown('SIGINT').catch(reportFailure)
  })
  process.on('SIGTERM', () => {
    shutdown('SIGTERM').catch(reportFailure)
  })

  child.on('exit', (code) => {
    exitCode = code ?? 0
    clearTimeout(hintTimer)
    if (closed) {
      return
    }
    closed = true
    if (ready) {
      console.log(`隧道已退出（code=${exitCode}）。`)
    } else {
      console.error(`隧道在拿到地址前退出（code=${exitCode}），请检查上面的 cloudflared 日志。`)
    }
    finish(exitCode).catch(reportFailure)
  })
}

async function reportFailure(error) {
  console.error(error instanceof Error ? error.message : String(error))
  await restoreAdminOrigin().catch((restoreError) => {
    console.error(`还原 ADMIN_ORIGIN 失败：${restoreError.message}`)
  })
  process.exit(1)
}

main().catch(reportFailure)
