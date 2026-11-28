import { spawn } from 'node:child_process'
import { on, once } from 'node:events'
import process from 'node:process'
import { emitKeypressEvents } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { styleText } from 'node:util'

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
  const [mode = 'menu', ...args] = process.argv.slice(2)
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

  // 直接用 Node 执行 Turbo 的入口，避免在 Windows 上经过 .cmd 转发终端输入。
  const turbo = fileURLToPath(import.meta.resolve('turbo/bin/turbo'))
  const filters = target.apps.map(({ packageName }) => `--filter=${packageName}`)
  const taskArgs = args[0] === '--' ? args.slice(1) : args
  const child = spawn(
    process.execPath,
    [
      turbo,
      'run',
      'dev',
      `--ui=${interactive ? 'tui' : 'stream'}`,
      '--env-mode=loose',
      ...filters,
      ...(taskArgs.length ? ['--', ...taskArgs] : []),
    ],
    { stdio: 'inherit' },
  )

  // 终端的中断也会送到 Turbo。等它清理任务后再退出启动脚本。
  const onInterrupt = () => {}
  process.on('SIGINT', onInterrupt)
  try {
    const [code, signal] = await once(child, 'exit')
    return code ?? (signal === 'SIGINT' ? 130 : 1)
  } finally {
    process.off('SIGINT', onInterrupt)
  }
}

try {
  process.exitCode = await start()
} catch (error) {
  console.error('启动开发环境失败', error.message)
  process.exitCode = 1
}
