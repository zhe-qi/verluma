import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { lineReader } from '../../libs/runtime/src/dev-channel.ts'
import { findDevApi, waitForDevApi } from './api-endpoint.ts'
import { cleanLine } from './dev-console.ts'
import type { DevApp } from './workspace.ts'

type Publish = (app: string, type: string, data: Record<string, unknown>) => void
type Instance = { child: ChildProcess; closed: Promise<void>; abort: AbortController }
const windows = process.platform === 'win32'
const vp = fileURLToPath(import.meta.resolve('vite-plus/bin'))

// vp 还会启动实际服务，关闭时需覆盖整个进程树。Unix 子进程必须独立成组。
export function stopDevProcess(child: ChildProcess, signal: NodeJS.Signals, onError: () => void) {
  const pid = child.pid
  if (!pid) {
    return
  }
  if (windows) {
    if (
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).status !== 0
    ) {
      child.kill(signal)
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      onError()
    }
  }
}

export function devServices(
  apps: DevApp[],
  args: string[],
  session: string,
  apiEnv: NodeJS.ProcessEnv,
  publish: Publish,
) {
  const pty =
    !windows &&
    spawnSync('python3', ['-c', 'import pty,sys;sys.exit(sys.version_info < (3,9))'], {
      stdio: 'ignore',
    }).status === 0
  const services = apps.map((app) => {
    let current: Instance | undefined
    let state = 'stopped'
    let address = ''
    let queue = Promise.resolve()
    const status = () => ({ app: app.name, state, address, pid: current?.child.pid })
    function update(next: string, url = '') {
      if (state === next && address === url) {
        return
      }
      state = next
      address = url
      publish(app.name, 'service', status())
    }
    function log(line: string, level = 'info') {
      publish(app.name, 'log', { line, level })
    }
    async function monitor(instance: Instance, previous?: { record: string; checked: number }) {
      const { signal } = instance.abort
      try {
        // 平时只检查进程和端口登记，避免每隔几秒产生一整条探针调用链。
        if (
          previous &&
          performance.now() - previous.checked < 30000 &&
          (await findDevApi(session))?.record === previous.record
        ) {
          return
        }
        const timeout = AbortSignal.timeout(state === 'starting' ? 600000 : 5000)
        // 串行重新查找本会话端口，覆盖热重载期间地址撤下和重新发布。
        const endpoint = await waitForDevApi(session, AbortSignal.any([signal, timeout]))
        if (!signal.aborted) {
          previous = { record: endpoint.record, checked: performance.now() }
          update('ready', endpoint.origin)
        }
      } catch {
        if (!signal.aborted) {
          previous = undefined
          update('unhealthy')
        }
      } finally {
        if (!signal.aborted) {
          setTimeout(() => {
            if (!signal.aborted) {
              void monitor(instance, previous)
            }
          }, 2000).unref()
        }
      }
    }
    function launch() {
      const api = app.name === 'api'
      const command = [
        process.execPath,
        vp,
        'run',
        '--no-cache',
        '--fail-if-no-match',
        '--log=interleaved',
        '--filter=' + app.packageName,
        'dev',
        ...args,
      ]
      if (pty && !api) {
        command.unshift('python3', join(import.meta.dirname, 'pty.py'))
      }
      const child = spawn(command[0]!, command.slice(1), {
        detached: !windows,
        stdio: 'pipe',
        env: { ...process.env, VERLUMA_DEV_SESSION: session, ...(api ? apiEnv : {}) },
      })
      child.stdin.on('error', () => child.stdin.destroy())
      child.on('error', (error) => log(cleanLine(error.message), 'error'))
      const instance: Instance = {
        child,
        abort: new AbortController(),
        closed: new Promise<void>((resolve) => {
          child.once('close', (code) => {
            if (current === instance) {
              current = undefined
              if (!instance.abort.signal.aborted) {
                instance.abort.abort()
                update(code === 0 ? 'stopped' : 'failed')
                log(
                  '进程已退出（' + (code ?? '信号') + '），选中服务按 r 重启',
                  code === 0 ? 'info' : 'error',
                )
              }
            }
            resolve()
          })
        }),
      }
      current = instance
      update('starting')
      child.once('spawn', () => {
        if (instance.abort.signal.aborted) {
          return
        }
        if (api) {
          void monitor(instance)
        } else if (state === 'starting') {
          update('running')
        }
      })
      for (const stream of [child.stdout, child.stderr]) {
        const read = lineReader(4096, (raw) => {
          const line = cleanLine(raw)
          if (!line) {
            return
          }
          const url =
            !api &&
            /(?:\bLocal:|\bListening on|\bServer running at|\bMetro waiting on)\s+((?:https?|exp):\/\/[^/\s]+)/i.exec(
              line,
            )?.[1]
          if (url && !instance.abort.signal.aborted) {
            update('ready', url)
          }
          log(
            line,
            /^E |\berror\b|\w+Error:|失败|异常/i.test(line)
              ? 'error'
              : /warn|⚠/i.test(line)
                ? 'warn'
                : 'info',
          )
        })
        stream.setEncoding('utf8').on('data', read).once('end', read.flush)
      }
    }
    async function stop(restart: boolean) {
      const instance = current
      if (!instance) {
        update('stopped')
        return
      }
      instance.abort.abort()
      update(restart ? 'restarting' : 'stopping')
      const { child } = instance
      const kill = (signal: NodeJS.Signals) =>
        stopDevProcess(child, signal, () => log('关闭进程组失败', 'error'))
      kill('SIGTERM')
      const deadline = setTimeout(() => kill('SIGKILL'), 10000).unref()
      await instance.closed
      clearTimeout(deadline)
      if (!restart) {
        update('stopped')
      }
    }
    return {
      status,
      async control(action: string, data?: string) {
        if (action === 'input') {
          const stdin = current?.child.stdin
          if (stdin?.writable && !stdin.writableNeedDrain && data) {
            stdin.write(data)
          }
          return
        }
        queue = queue
          .then(async () => {
            if (action !== 'start') {
              await stop(action === 'restart')
            }
            if (action !== 'stop' && !current) {
              launch()
            }
          })
          .catch((error) => {
            update('failed')
            log(cleanLine(String(error)), 'error')
          })
        return queue
      },
    }
  })
  return {
    status: () => services.map((service) => service.status()),
    async control(action: string, name: string, data?: string) {
      const selected = services.filter(
        (service) => service.status().app === name || (name === 'all' && action !== 'input'),
      )
      if (!selected.length) {
        throw new Error('请指定有效的服务名')
      }
      await Promise.all(selected.map((service) => service.control(action, data)))
    },
  }
}
