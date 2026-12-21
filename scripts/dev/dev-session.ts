import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { encodeEvent, eventWriter, lineReader } from '../../libs/runtime/src/dev-channel.ts'
import { listenForApi, viewSession } from './dev-console.ts'
import { devServices } from './dev-services.ts'
import type { DevApp } from './workspace.ts'

const directory = join(homedir(), '.verluma', 'sessions')
const key = createHash('sha256')
  .update(import.meta.dirname)
  .digest('hex')
  .slice(0, 20)
const record = join(directory, key + '.json')
type Session = { pid: number; session: string; token: string }
type Options = { apps: DevApp[]; args: string[]; background: boolean }
type Command = { action: string; app?: string; data?: string; token?: string }

function active() {
  try {
    const info: Session = JSON.parse(readFileSync(record, 'utf8'))
    process.kill(info.pid, 0)
    return info
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      rmSync(record, { force: true })
    } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
    return undefined
  }
}
function endpoint(id: string) {
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\verluma-control-' + id
    : join(directory, id.slice(0, 20) + '.sock')
}

// 只保存 API 已筛选过的帧和普通日志，按时间和字节数双重淘汰。
export function devHistory() {
  const frames: { line: string; at: number; bytes: number; type: string }[] = []
  let bytes = 0
  function expire() {
    const cutoff = performance.now() - 600000
    while (
      frames.length > 8192 ||
      bytes > 16 * 1024 * 1024 ||
      (frames[0]?.at ?? Infinity) < cutoff
    ) {
      bytes -= frames.shift()!.bytes
    }
  }
  return {
    expire,
    append(type: string, line: string) {
      const size = Buffer.byteLength(line)
      frames.push({ line, type, at: performance.now(), bytes: size })
      bytes += size
      expire()
    },
    replay(write: ReturnType<typeof eventWriter>) {
      expire()
      for (const { type, line } of frames.slice(-500)) {
        write(type, line)
      }
    },
    query(action: string, id: string) {
      expire()
      const events = frames
        .filter((f) => ['summary', 'detail', 'span'].includes(f.type))
        .map((f) => JSON.parse(f.line))
      const summaries = events.filter(
        (e) =>
          e.type === 'summary' &&
          (action === 'inspect' ? e.requestId === id : e.traceId === id || e.otelTraceId === id),
      )
      const matched = new Set(summaries)
      const traces = new Set(summaries.map((e) => e.otelTraceId).filter(Boolean))
      const requests = new Set(summaries.map((e) => e.requestId).filter(Boolean))
      return events.filter((e) =>
        e.type === 'summary'
          ? matched.has(e)
          : e.type === 'span'
            ? traces.has(e.otelTraceId)
            : requests.has(e.requestId),
      )
    },
  }
}

async function supervise({ apps, args, background }: Options) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (active()) {
    throw new Error('已有开发会话，请运行 pnpm dev attach 或 pnpm dev status')
  }
  const session = randomUUID().replaceAll('-', '')
  const token = randomBytes(32).toString('hex')
  const history = devHistory()
  const eviction = setInterval(history.expire, 1000).unref()
  const viewers = new Map<Socket, ReturnType<typeof eventWriter>>()
  function forward(type: string, line: string) {
    if (type !== 'service') {
      history.append(type, line)
    }
    for (const write of viewers.values()) {
      write(type, line)
    }
  }
  const api = await listenForApi(session, forward)
  const services = devServices(apps, args, session, api.env, (app, type, data) =>
    forward(type, encodeEvent(session, app, type, data)),
  )
  let stopping = false
  let owner: Socket | null = null
  const orphan = setTimeout(() => {
    if (!background && !owner) {
      void shutdown()
    }
  }, 15000).unref()
  const clients = new Set<Socket>()
  async function shutdown() {
    if (stopping) {
      return
    }
    stopping = true
    server.close()
    clearInterval(eviction)
    await services.control('stop', 'all')
    api.close()
    rmSync(record, { force: true })
    for (const client of clients) {
      client.end()
    }
  }
  async function handle(socket: Socket, { action, app = '', data }: Command) {
    if (stopping) {
      return
    }
    if (action === 'down') {
      await shutdown()
      return
    }
    if (action === 'attach' && !viewers.has(socket)) {
      socket.setTimeout(0)
      if (!owner && !background) {
        owner = socket
        clearTimeout(orphan)
      }
      const write = eventWriter(socket, session)
      viewers.set(socket, write)
      for (const status of services.status()) {
        write('service', encodeEvent(session, status.app, 'service', status))
      }
      history.replay(write)
      return
    }
    if (action === 'detach' && viewers.has(socket)) {
      if (owner === socket) {
        owner = null
        background = true
      }
      viewers.delete(socket)
      socket.end()
      return
    }
    if (action === 'input' && viewers.has(socket)) {
      await services.control(action, app, data)
      return
    }
    if (['restart', 'start', 'stop'].includes(action)) {
      await services.control(action, app)
      if (viewers.has(socket)) {
        return
      }
    } else if (action === 'inspect' || action === 'trace') {
      if (!app) {
        throw new Error('请提供完整标识')
      }
      const entries = history.query(action, app)
      if (!entries.length) {
        throw new Error('会话缓存中未找到记录，请用 pnpm logs 查询历史摘要')
      }
      socket.end(JSON.stringify(entries))
      return
    } else if (action !== 'status') {
      throw new Error('未知开发命令')
    }
    socket.end(JSON.stringify(services.status()))
  }
  const server = createServer((socket) => {
    clients.add(socket)
    socket.setTimeout(30000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clients.delete(socket)
      viewers.delete(socket)
      if (owner === socket) {
        void shutdown()
      }
    })
    socket.setEncoding('utf8')
    let first = true
    socket.on(
      'data',
      lineReader(8192, (line) => {
        try {
          const command: Command = JSON.parse(line)
          if (first && command.token !== token) {
            socket.destroy()
            return
          }
          if (!first && !viewers.has(socket)) {
            socket.destroy()
            return
          }
          first = false
          void handle(socket, command).catch((error) => {
            if (!viewers.has(socket)) {
              socket.end(JSON.stringify({ error: String(error) }))
            }
          })
        } catch {
          socket.destroy()
        }
      }),
    )
  })
  server.maxConnections = 16
  const temporary = record + '.' + session
  try {
    server.listen(endpoint(session))
    await once(server, 'listening')
    writeFileSync(temporary, JSON.stringify({ session, token, pid: process.pid }), {
      mode: 0o600,
      flag: 'wx',
    })
    linkSync(temporary, record)
  } catch (error) {
    clearTimeout(orphan)
    api.close()
    server.close()
    throw error
  } finally {
    rmSync(temporary, { force: true })
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())
  await services.control('start', 'all')
}

export async function startSession(
  apps: DevApp[],
  args: string[],
  env: NodeJS.ProcessEnv,
  background: boolean,
) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const ready = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => reject(new Error('开发会话意外退出')))
    child.once('message', (message) =>
      message === 'ready'
        ? resolve()
        : reject(new Error(typeof message === 'string' ? message : '开发会话启动失败')),
    )
  })
  child.send({ apps, args, background })
  try {
    await ready
  } finally {
    if (child.connected) {
      child.disconnect()
    }
    child.unref()
  }
  if (background) {
    console.log('后台启动中，运行 pnpm dev status 查看状态，pnpm dev attach 连接终端。')
    return
  }
  await sessionCommand('attach', [])
}

export async function sessionCommand(action: string, args: string[]) {
  const needsTarget = ['restart', 'stop', 'start', 'inspect', 'trace'].includes(action)
  const params = args.filter((arg) => arg !== '--json')
  if (
    params.length !== (needsTarget ? 1 : 0) ||
    params.some((arg) => !arg || arg.startsWith('-'))
  ) {
    throw new Error('命令参数错误，请运行 pnpm dev --help')
  }
  const info = active()
  if (!info) {
    throw new Error('当前工作区没有开发会话，请先运行 pnpm dev 或 pnpm dev up')
  }
  const socket = createConnection(endpoint(info.session))
  await once(socket, 'connect')
  socket.write(JSON.stringify({ token: info.token, action, app: params[0] }) + '\n')
  if (action === 'attach') {
    return viewSession(socket, info.session)
  }
  socket.setEncoding('utf8')
  let result = ''
  for await (const chunk of socket) {
    result += chunk
  }
  if (action === 'down') {
    console.log('开发会话已关闭')
    return
  }
  const response = JSON.parse(result)
  if (response.error) {
    throw new Error(response.error)
  }
  if (action === 'status' && !args.includes('--json')) {
    console.table(response)
  } else {
    console.log(result)
  }
}

if (import.meta.main && process.send) {
  process.once('message', (options: Options) => {
    void supervise(options).then(
      () => process.send?.('ready'),
      (error) => process.send?.(String(error)),
    )
  })
}
