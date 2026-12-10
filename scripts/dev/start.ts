import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { emitKeypressEvents } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'

import { Effect } from 'effect'

import { errorMessage, runScript, tryAsync, trySync } from '../effect-script.ts'
import { waitForDevApi } from './api-endpoint.ts'

const { stdin, stdout } = process
const api = { packageName: '@verluma/api' }
const admin = { packageName: '@verluma/admin' }
const targets = {
  all: [api, admin],
  api: [api],
  admin: [admin],
} as const
type Target = keyof typeof targets
type App = typeof api | typeof admin
type Launch = (app: App, env?: NodeJS.ProcessEnv) => ChildProcess
// 无参数启动时只提供这四个入口；lite 是 all 的免 Docker 变体。
const choices = [
  { target: 'all', label: 'API + 管理台' },
  { target: 'lite', label: 'API + 管理台（免 Docker）' },
  { target: 'admin', label: '仅管理台' },
  { target: 'api', label: '仅 API' },
] as const

async function selectTarget() {
  let index = 0
  let rendered = 0
  const hint = '↑ ↓ 选择 · Enter 启动 · Ctrl+C 取消'
  const render = () => {
    if (rendered > 0) {
      stdout.moveCursor(0, -rendered)
      stdout.clearScreenDown()
    }
    const lines = ['选择要启动的应用']
    for (const [option, { label }] of choices.entries()) {
      const selected = option === index
      const marker = selected ? styleText(['bold', 'yellow'], '❯') : ' '
      lines.push(`${marker} ${selected ? styleText(['bold'], label) : label}`)
    }
    lines.push(hint)
    stdout.write(`${lines.join('\n')}\n`)
    rendered = lines.length
  }

  const { isRaw } = stdin
  emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  try {
    render()
    stdin.resume()
    for await (const [, key] of on(stdin, 'keypress', { close: ['end'] }) as AsyncIterable<
      [string, { ctrl?: boolean; name?: string }]
    >) {
      if ((key.ctrl && key.name === 'c') || key.name === 'escape') {
        return null
      }
      if (key.name === 'return' || key.name === 'enter') {
        return choices[index]?.target ?? null
      }
      if (key.name === 'up' || key.name === 'down') {
        const step = key.name === 'up' ? -1 : 1
        index = (index + step + choices.length) % choices.length
        render()
      }
    }
    return null
  } finally {
    stdin.pause()
    stdin.setRawMode(isRaw)
  }
}

/** `dev:lite [api|all] [--reset] [-- 其他参数]`：子目标与重置标记不进 vp 的转发参数。 */
function parseLiteArgs(rawArgs: string[]) {
  const args = []
  let reset = process.env.VERLUMA_DEV_LITE_RESET === '1'
  let target: 'all' | 'api' = 'all'
  for (const arg of rawArgs) {
    if (arg === '--reset') {
      reset = true
    } else if ((arg === 'api' || arg === 'all') && args.length === 0 && target === 'all') {
      target = arg
    } else {
      args.push(arg)
    }
  }
  return { args, reset, target }
}

const start = Effect.gen(function* () {
  const [rawTarget = '', ...rawArgs] = process.argv.slice(2)
  // 交互终端给四项固定选择；CI 与管道没有 TTY，沿用只启动 API 的行为。
  const interactive = stdin.isTTY && stdout.isTTY && (!process.env.CI || process.env.CI === 'false')
  const selected =
    rawTarget === '' ? (interactive ? yield* tryAsync(selectTarget) : 'api') : rawTarget
  if (selected === null) {
    return 0
  }
  let targetName = selected
  let args = rawArgs
  let liteMode = false

  if (selected === 'lite') {
    liteMode = true
    const lite = parseLiteArgs(rawArgs)
    targetName = lite.target
    args = lite.args
    if (lite.reset) {
      const liteDir =
        process.env.VERLUMA_DEV_LITE_DIR?.trim() ||
        resolve(import.meta.dirname, '../../.cache/dev-lite')
      yield* tryAsync(() => rm(liteDir, { recursive: true, force: true }))
      stdout.write(`[dev:lite] 已重置本地数据目录：${liteDir}\n`)
    }
  }

  // 必须用 hasOwn：直接下标会命中 `toString`、`constructor` 等继承属性，把「未知目标」变成崩溃。
  const apps = Object.hasOwn(targets, targetName) ? targets[targetName as Target] : undefined
  if (!apps) {
    return yield* Effect.fail(
      new Error(
        targetName === ''
          ? '缺少启动目标：在交互终端运行 pnpm dev，或直接指定 pnpm dev:all / dev:lite / dev:api / dev:admin'
          : `未知的开发启动目标：${targetName}`,
      ),
    )
  }

  const baseEnv = liteMode ? { ...process.env, VERLUMA_DEV_LITE: '1' } : process.env
  // 用 Node 直接执行项目本地的 vp，避免在 Windows 上经过 .cmd 转发终端输入。
  const vp = yield* trySync(() => fileURLToPath(import.meta.resolve('vite-plus/bin')))
  const taskArgs = args[0] === '--' ? args.slice(1) : args
  const run: Launch = (app, env = baseEnv) =>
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

  if (targetName === 'all') {
    return yield* tryAsync(() => startTogether(run, baseEnv))
  }

  return yield* tryAsync(() => startSingle(run(apps[0], baseEnv)))
})

async function startSingle(child: ChildProcess) {
  // 终端的中断也会送到 vp。等它清理任务后再退出启动脚本；收到 SIGTERM 时转发给子进程确保级联优雅停机。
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

async function exitCode(child: ChildProcess) {
  const [code, signal] = await once(child, 'exit')
  return code ?? (signal === 'SIGINT' ? 130 : 1)
}

async function startTogether(run: Launch, baseEnv = process.env) {
  const session = randomUUID().replaceAll('-', '')
  const stopped = new AbortController()
  const timeout = AbortSignal.timeout(60_000)
  const children: ChildProcess[] = []
  const exits: Promise<number>[] = []
  const launch = (app: App, env: NodeJS.ProcessEnv) => {
    const child = run(app, env)
    children.push(child)
    const exited = exitCode(child)
    exits.push(exited)
    void exited.then(
      () => stopped.abort(),
      () => stopped.abort(),
    )
    return exited
  }
  const stop = (signal: NodeJS.Signals) => {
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
    const apiExit = launch(api, { ...baseEnv, VERLUMA_DEV_SESSION: session })
    try {
      await waitForDevApi(session, AbortSignal.any([stopped.signal, timeout]))
    } catch (error) {
      if (stopped.signal.aborted) {
        return (await apiExit) || 1
      }
      if (timeout.aborted) {
        throw new Error('等待 API 的 /readyz 就绪超时', { cause: error })
      }
      throw error
    }
    void launch(admin, baseEnv)
    return await Promise.race(exits)
  } finally {
    stop('SIGTERM')
    await Promise.allSettled(exits)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

await runScript(start, (error) => {
  console.error('启动开发环境失败', errorMessage(error))
})
