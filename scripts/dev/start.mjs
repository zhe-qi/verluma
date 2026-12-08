import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { emitKeypressEvents } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'

import { waitForDevApi } from './api-endpoint.ts'

const { stdin, stdout } = process
const api = { packageName: '@verluma/api', label: 'Verluma API 服务', color: 'cyan' }
const admin = { packageName: '@verluma/admin', label: 'Verluma 管理控制台', color: 'green' }
const targets = [
  { name: 'all', apps: [api, admin] },
  { name: 'api', apps: [api] },
  { name: 'admin', apps: [admin] },
]

async function selectTarget() {
  let index = 0
  const render = () => {
    const options = targets.map(({ apps }, option) => {
      const selected = index === option
      const marker = selected ? styleText(['bold', 'yellow'], '❯') : ' '
      const labels = apps.map(({ label, color }) =>
        styleText(selected ? ['bold', color] : color, label),
      )
      return `${marker} ${labels.join(' + ')}`
    })
    stdout.write(
      ['选择要启动的应用', ...options, '↑ ↓ 选择 · Enter 启动 · Ctrl+C 取消', ''].join('\n'),
    )
  }

  const { isRaw } = stdin
  emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  try {
    render()
    stdin.resume()
    for await (const [, key] of on(stdin, 'keypress', { close: ['end'] })) {
      if ((key.ctrl && key.name === 'c') || key.name === 'escape') {
        return null
      }
      if (key.name === 'return' || key.name === 'enter') {
        return targets[index]
      }
      if (key.name === 'up' || key.name === 'down') {
        const step = key.name === 'up' ? -1 : 1
        index = (index + step + targets.length) % targets.length
        stdout.moveCursor(0, -(targets.length + 2))
        stdout.clearScreenDown()
        render()
      }
    }
    return null
  } finally {
    stdin.pause()
    stdin.setRawMode(isRaw)
  }
}

async function start() {
  const [rawMode = 'menu', ...rawArgs] = process.argv.slice(2)
  let mode = rawMode
  let args = rawArgs
  let liteMode = false

  if (rawMode === 'lite') {
    liteMode = true
    const cleaned = []
    let reset = process.env.VERLUMA_DEV_LITE_RESET === '1'
    let subTarget = 'all'
    for (const arg of rawArgs) {
      if (arg === '--reset') {
        reset = true
      } else if ((arg === 'api' || arg === 'all') && cleaned.length === 0 && subTarget === 'all') {
        subTarget = arg
      } else {
        cleaned.push(arg)
      }
    }
    mode = subTarget
    args = cleaned
    if (reset) {
      const liteDir =
        process.env.VERLUMA_DEV_LITE_DIR?.trim() ||
        resolve(import.meta.dirname, '../../.cache/dev-lite')
      await rm(liteDir, { recursive: true, force: true })
      stdout.write(`[dev:lite] 已重置本地数据目录：${liteDir}\n`)
    }
  }

  const interactive = stdin.isTTY && stdout.isTTY && (!process.env.CI || process.env.CI === 'false')
  const target =
    mode === 'menu' && interactive
      ? await selectTarget()
      : targets.find(({ name }) => name === (mode === 'menu' ? 'api' : mode))
  if (target === null) {
    return 0
  }
  if (!target) {
    throw new Error(`未知的开发启动目标：${mode}`)
  }

  const baseEnv = liteMode ? { ...process.env, VERLUMA_DEV_LITE: '1' } : process.env
  // 用 Node 直接执行项目本地的 vp，避免在 Windows 上经过 .cmd 转发终端输入。
  const vp = fileURLToPath(import.meta.resolve('vite-plus/bin'))
  const taskArgs = args[0] === '--' ? args.slice(1) : args
  const run = (app, env = baseEnv) =>
    spawn(
      process.execPath,
      [
        vp,
        'run',
        '--parallel',
        '--no-cache',
        '--fail-if-no-match',
        '--log=labeled',
        `--filter=${app.packageName}`,
        'dev',
        ...taskArgs,
      ],
      { stdio: 'inherit', env },
    )

  if (target.name === 'all') {
    return startTogether(run, baseEnv)
  }

  // 终端的中断也会送到 vp。等它清理任务后再退出启动脚本；收到 SIGTERM 时转发给子进程确保级联优雅停机。
  const child = run(target.apps[0], baseEnv)
  const onInterrupt = () => {}
  const onTerminate = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
    }
  }
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  try {
    return await exitCode(child)
  } finally {
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onTerminate)
  }
}

async function exitCode(child) {
  const [code, signal] = await once(child, 'exit')
  return code ?? (signal === 'SIGINT' ? 130 : 1)
}

async function startTogether(run, baseEnv = process.env) {
  const session = randomUUID().replaceAll('-', '')
  const stopped = new AbortController()
  const timeout = AbortSignal.timeout(60_000)
  const children = []
  const exits = []
  const launch = (app, env) => {
    const child = run(app, env)
    children.push(child)
    const exited = exitCode(child)
    exits.push(exited)
    void exited.then(
      () => stopped.abort(),
      () => stopped.abort(),
    )
  }
  const stop = (signal) => {
    stopped.abort()
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal)
      }
    }
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    launch(api, { ...baseEnv, VERLUMA_DEV_SESSION: session })
    try {
      await waitForDevApi(session, AbortSignal.any([stopped.signal, timeout]))
    } catch (error) {
      if (stopped.signal.aborted) {
        return (await exits[0]) || 1
      }
      if (timeout.aborted) {
        throw new Error('等待 API 的 /readyz 就绪超时', { cause: error })
      }
      throw error
    }
    launch(admin, baseEnv)
    return await Promise.race(exits)
  } finally {
    stop('SIGTERM')
    await Promise.allSettled(exits)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

try {
  process.exitCode = await start()
} catch (error) {
  console.error('启动开发环境失败', error.message)
  process.exitCode = 1
}
