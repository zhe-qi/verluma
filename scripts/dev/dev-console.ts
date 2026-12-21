import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'

import {
  consoleProtocol,
  eventWriter,
  frameLimit,
  lineReader,
} from '../../libs/runtime/src/dev-channel.ts'
import { consoleExecutable } from './dev-console-binary.ts'

export function cleanLine(raw: string) {
  return stripVTControlCharacters(raw)
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .trimEnd()
}

/** 票据的两半分别验证发送者和接收者。套接字只向本次 API 子进程公布。 */
export async function listenForApi(session: string, forward: ReturnType<typeof eventWriter>) {
  const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'vl-'))
  const path = directory
    ? join(directory, 'dev')
    : `\\\\.\\pipe\\verluma-${randomBytes(16).toString('hex')}`
  const ticket = randomBytes(32).toString('hex')
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(2000, () => socket.destroy())
    let authenticated = false
    socket.setEncoding('utf8')
    socket.on(
      'data',
      lineReader(frameLimit, (line) => {
        if (!authenticated) {
          if (line !== `${consoleProtocol} ${ticket.slice(0, 32)}`) {
            socket.destroy()
            return
          }
          authenticated = true
          socket.setTimeout(0)
          socket.write(ticket.slice(32))
          return
        }
        try {
          const frame = JSON.parse(line)
          if (
            frame?.v === consoleProtocol &&
            frame.session === session &&
            frame.app === 'api' &&
            ['detail', 'summary', 'span', 'dropped'].includes(frame.type)
          ) {
            forward(frame.type, line + '\n')
            return
          }
        } catch {
          // 消息可能带正文，解析错误不能打印原文。
          socket.destroy()
          return
        }
        socket.destroy()
      }),
    )
  })
  server.maxConnections = 4
  function close() {
    for (const socket of sockets) {
      socket.destroy()
    }
    if (server.listening) {
      server.close()
    }
    if (directory) {
      try {
        rmdirSync(directory)
      } catch {
        // 只移除本次空目录，绝不递归删除其他文件。
        process.emitWarning('无法移除开发终端临时目录')
      }
    }
  }
  try {
    server.listen(path)
    await once(server, 'listening')
    server.on('error', close)
  } catch (error) {
    close()
    throw error
  }
  return { close, env: { VERLUMA_DEV_SOCKET: path, VERLUMA_DEV_TICKET: ticket } }
}

function saveTerminal() {
  const state =
    process.platform !== 'win32' &&
    spawnSync('stty', ['-g'], {
      stdio: ['inherit', 'pipe', 'ignore'],
      encoding: 'utf8',
    })
  const saved = state && state.status === 0 && state.stdout.trim()
  return () => {
    if (saved) {
      spawnSync('stty', [saved], { stdio: ['inherit', 'ignore', 'ignore'] })
    } else if (process.stdin.isTTY) {
      process.stdin.setRawMode(true).setRawMode(false)
    }
    process.stdout.write('\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l')
  }
}

/** 仅查看器占用终端，断开时服务由会话进程负责清理。 */
export async function viewSession(socket: Socket, session: string) {
  let binary
  try {
    binary =
      process.stdin.isTTY && process.stdout.isTTY && process.env.VERLUMA_DEV_PLAIN !== '1'
        ? consoleExecutable()
        : undefined
  } catch {
    console.error('开发终端校验失败。')
  }
  let closeViewer = () => {}
  let write: ReturnType<typeof eventWriter> | undefined
  const quitting = new AbortController()
  const quit = () => {
    if (quitting.signal.aborted || !socket.writable) {
      return
    }
    quitting.abort()
    console.log('正在关闭开发服务…')
    socket.write('{"action":"down"}\n')
  }
  const closed = once(socket, 'close')
  let finished: Promise<void> | undefined
  if (binary) {
    const restore = saveTerminal()
    const child = spawn(binary, [], { stdio: ['pipe', 'inherit', 'pipe'] })
    closeViewer = () => {
      child.stdin.end()
      const deadline = setTimeout(() => child.kill('SIGKILL'), 1500).unref()
      void finished?.then(() => clearTimeout(deadline))
    }
    process.once('exit', restore)
    child.stdin.on('error', () => child.stdin.destroy())
    child.on('error', () => child.stdin.destroy())
    write = eventWriter(child.stdin, session)
    child.stderr.setEncoding('utf8')
    child.stderr.on(
      'data',
      lineReader(4096, (line) => {
        if (line.startsWith('{') && socket.writable) {
          socket.write(line + '\n')
        }
      }),
    )
    finished = new Promise((resolve) => {
      child.once('close', (code) => {
        process.off('exit', restore)
        write = undefined
        if (code !== 0) {
          restore()
        }
        if (socket.writable && !socket.readableEnded) {
          if (code === 0) {
            quit()
          } else {
            console.error('开发终端异常退出，切换普通日志。按 Ctrl+C 停止。')
          }
        }
        resolve()
      })
    })
  } else {
    console.error(
      process.stdout.isTTY && process.env.VERLUMA_DEV_PLAIN !== '1'
        ? '使用普通日志。运行 pnpm dev install 安装终端，Ctrl+C 停止服务。'
        : '使用普通日志，Ctrl+C 停止服务。',
    )
  }
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)
  process.on('SIGHUP', quit)
  socket.setEncoding('utf8')
  socket.on(
    'data',
    lineReader(frameLimit, (line) => {
      if (quitting.signal.aborted) {
        return
      }
      const frame = JSON.parse(line)
      if (write) {
        write(frame.type, line + '\n')
      } else if (['log', 'summary', 'service', 'dropped'].includes(frame.type)) {
        const message =
          frame.line ??
          (frame.type === 'service'
            ? [frame.state, frame.address].join(' ')
            : JSON.stringify(frame))
        if (!process.stdout.write('[' + frame.app + '] ' + cleanLine(message) + '\n')) {
          socket.pause()
          process.stdout.once('drain', () => socket.resume())
        }
      }
    }),
  )
  try {
    await closed
    if (quitting.signal.aborted) {
      console.log('开发服务已退出。')
    }
  } finally {
    process.off('SIGINT', quit)
    process.off('SIGTERM', quit)
    process.off('SIGHUP', quit)
    closeViewer()
    await finished
  }
}
