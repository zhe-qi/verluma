import type { ChildProcess } from 'node:child_process'
import process from 'node:process'
import { createInterface, emitKeypressEvents, type Key } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'

import { Clock, Effect } from 'effect'

import type { DevApp } from './workspace.ts'

const { stdin, stdout } = process
const logo = [
  '█   █ █████ ████  █     █   █ █   █  ███ ',
  '█   █ █     █   █ █     █   █ ██ ██ █   █',
  '█   █ ████  ████  █     █   █ █ █ █ █████',
  ' █ █  █     █  █  █     █   █ █   █ █   █',
  '  █   █████ █   █ █████  ███  █   █ █   █',
]
const mint = 86,
  muted = 245,
  red = 210,
  yellow = 222,
  blue = 111
const tint = (n: number, text: string) =>
  process.env.NO_COLOR ? text : `\x1b[38;5;${n}m${text}\x1b[39m`
const dim = (text: string) => tint(muted, text)
const accent = (text: string) => tint(mint, text)
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})
const clock = () => timeFormat.format(Effect.runSync(Clock.currentTimeMillis))
const sanitize = (text: string) =>
  stripVTControlCharacters(text)
    .replace(/\p{Cc}/gu, ' ')
    .trimEnd()

// 按终端单元格裁剪，中文和常见表情占两列。
const charWidth = (char: string) =>
  /[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60\p{Extended_Pictographic}]/u.test(char)
    ? 2
    : 1
function cellWidth(text: string) {
  let width = 0
  for (const char of text) {
    width += charWidth(char)
  }
  return width
}
export function fit(text: string, width: number) {
  let out = '',
    used = 0
  for (const char of text) {
    const size = charWidth(char)
    if (used + size > width) {
      break
    }
    used += size
    out += char
  }
  return out + ' '.repeat(Math.max(0, width - used))
}

// 只读本次启动进程的输出，避免共享 dev.ndjson 混入其它会话。
export function parseLine(app: string, raw: string) {
  const line = sanitize(raw).slice(0, 4096)
  const match =
    app === 'api'
      ? /^([✓!✗]) (.+?) (?:(\d{3}) )?([\d.]+)ms db=(\d+)(?: tx=([\d.]+)ms)? trace=(\S+)/.exec(line)
      : null
  const severity = match
    ? match[1] === '✗'
      ? red
      : match[1] === '!'
        ? yellow
        : mint
    : /^E |\berror\b|\w+Error:|失败|异常|^\s*error:/i.test(line)
      ? red
      : /warn|⚠/i.test(line)
        ? yellow
        : 0
  return {
    app,
    time: clock(),
    line,
    summary: match?.[2] ?? line.trim(),
    severity,
    status: match?.[3],
    ms: match?.[4],
    db: match?.[5],
    tx: match?.[6],
    trace: match?.[7],
    extra: [] as string[],
  }
}
type Entry = ReturnType<typeof parseLine>

export function openConsole(apps: DevApp[], quit: () => void) {
  const wasRaw = stdin.isRaw
  const services = ['all', ...apps.map((a) => a.name)]
  const events: Entry[] = []
  const endpoints = new Map<string, string>()
  const active = new Set<string>()
  const start = performance.now()
  let selected = 0,
    errors = false,
    detail = false,
    boot = true,
    closed = false,
    dirty = true
  let focus: Entry | undefined
  const filtered = () =>
    events.filter(
      (e) =>
        (!selected || e.app === services[selected]) &&
        (!errors || e.severity === red || e.severity === yellow),
    )
  const appColor = (name: string) =>
    [mint, 141, blue, yellow][(services.indexOf(name) - 1) % 4] ?? mint
  function status(name: string) {
    const address = endpoints.get(name)
    return address ? accent(address) : active.has(name) ? tint(yellow, 'running') : dim('waiting')
  }
  function paint() {
    if (closed || (!dirty && !boot) || stdout.writableNeedDrain) {
      return
    }
    dirty = false
    const w = Math.max(0, stdout.columns - 1),
      h = stdout.rows
    const bar = dim('─'.repeat(w))
    const rows: string[] = []
    const list = filtered()
    if (focus && !list.includes(focus)) {
      focus = list[0]
    }
    const entry = focus ?? list.at(-1)
    const compact = w < 78 || h < 15
    if (w < 44 || h < 10) {
      rows.push('请放大终端 · q 退出')
    } else if (boot) {
      rows.push(accent('❯ ') + 'pnpm dev   ' + dim('·  workspace'), '')
      logo.forEach((v, i) =>
        rows.push(
          tint(i < 3 ? mint : blue, v) +
            (w < 64
              ? ''
              : '    ' +
                [
                  'DEVELOPMENT',
                  dim('─────────────'),
                  dim('Node  ') + process.version,
                  dim('Apps  ') + apps.length,
                  dim('Time  ') + ((performance.now() - start) / 1000).toFixed(1) + ' s',
                ][i]),
        ),
      )
      rows.push('', bar)
      for (const app of apps) {
        rows.push('  ' + fit(app.name, 16) + status(app.name))
      }
      rows.push(
        '',
        ...events.slice(-Math.max(1, h - rows.length - 3)).map((e) => dim(fit(e.summary, w))),
        dim('Enter 跳过启动画面    q 退出'),
      )
    } else {
      const current = services[selected] ?? 'all'
      const failures = list.filter((e) => e.severity === red).length
      const warnings = list.filter((e) => e.severity === yellow).length
      const mode = errors ? '异常' : focus ? '暂停' : '实时'
      rows.push(
        accent('◢◤ ') +
          'VERLUMA  ' +
          dim('/ ') +
          fit(current, Math.min(18, w - 35)) +
          '  ' +
          (failures ? tint(red, failures + ' 错误') : dim('0 错误')) +
          (!compact && warnings ? tint(yellow, '   ' + warnings + ' 告警') : '') +
          '  ' +
          accent(mode),
        bar,
      )
      const bottom: string[] = []
      if (detail && entry) {
        bottom.push(bar)
        if (entry.trace) {
          bottom.push(
            tint(entry.severity, fit(entry.summary, w - 19)) +
              fit((entry.status ?? '') + '  ' + entry.ms + ' ms', 19),
            'Trace  ' + fit(entry.trace, w - 7),
            dim('数据库查询  ') + entry.db + (entry.tx ? dim('   事务  ') + entry.tx + ' ms' : ''),
          )
          for (const note of entry.extra.slice(0, 3)) {
            bottom.push(tint(yellow, fit(note.trim(), w)))
          }
        } else {
          let remaining = entry.line
          for (let i = 0; i < 4 && remaining; i++) {
            const part = fit(remaining, w).trimEnd()
            bottom.push(part)
            remaining = remaining.slice(part.length).trimStart()
          }
        }
      }
      bottom.push(
        bar,
        compact
          ? '←→ 服务  ↑↓ 日志  ↵ 详情  e 异常  q 退出'
          : '←→ 服务    ↑↓ 日志    Enter 详情    e 异常    End 跟随    q 退出',
      )
      const left = [
        '',
        ...services.map(
          (s, i) =>
            (selected === i ? accent('▸ ') : '  ') + (i ? tint(appColor(s), fit(s, 12)) : 'all'),
        ),
        '',
        dim('ENDPOINTS'),
        ...apps.flatMap((a) => [dim(fit(a.name, 19)), status(a.name)]),
      ]
      if (compact) {
        rows.push(
          fit(current, 14) +
            (selected
              ? status(current)
              : dim(
                  apps
                    .map((a) => a.name)
                    .join(' · ')
                    .slice(0, 14),
                )),
        )
      }
      if (!compact) {
        rows.push(
          dim('SERVICES            │   TIME     APP      EVENT'.padEnd(w - 14) + '  STATUS  TIME'),
        )
      }
      if (bottom.length > h - rows.length - 1) {
        bottom.splice(h - rows.length - 3, bottom.length - (h - rows.length - 1))
      }
      const count = Math.max(1, h - rows.length - bottom.length)
      const index = entry ? list.indexOf(entry) : 0
      const offset = Math.max(0, Math.min(list.length - count, index - Math.floor(count / 2)))
      const side = compact ? 0 : 22
      const space = w - side
      const sideOffset = Math.max(0, selected + 2 - count)
      for (let i = 0; i < count; i++) {
        const e = list.at(offset + i)
        const label = left[sideOffset + i] ?? ''
        const prefix = compact
          ? ''
          : label +
            ' '.repeat(Math.max(0, 20 - cellWidth(stripVTControlCharacters(label)))) +
            dim('│ ')
        if (!e) {
          rows.push(prefix + (i === 0 ? dim(errors ? '没有错误或告警' : '等待事件…') : ''))
          continue
        }
        const tail = e.ms ? fit('  ' + (e.status ?? '') + '  ' + e.ms + 'ms', 14) : ''
        const nameWidth = compact ? 7 : 9
        const summary = fit(e.summary, space - 11 - nameWidth - tail.length)
        rows.push(
          prefix +
            (entry === e ? (process.env.NO_COLOR ? '' : '\x1b[48;5;235m') + accent('› ') : '  ') +
            dim(e.time) +
            ' ' +
            tint(appColor(e.app), fit(e.app, nameWidth)) +
            (e.severity === red
              ? tint(red, summary)
              : e.severity === yellow
                ? tint(yellow, summary)
                : summary) +
            tint(e.severity, tail) +
            (entry === e && !process.env.NO_COLOR ? '\x1b[49m' : ''),
        )
      }
      rows.push(...bottom)
    }
    stdout.write(
      '\x1b[H' +
        rows
          .slice(0, h)
          .map((r) => r + '\x1b[K')
          .join('\r\n') +
        '\x1b[J',
    )
  }
  function keypress(_: string, key: Key) {
    if (key.name === 'q' || (key.ctrl && key.name === 'c')) {
      quit()
      return
    }
    if (boot) {
      boot = false
    } else if (key.name === 'left' || key.name === 'right' || key.name === 'e') {
      if (key.name === 'e') {
        errors = !errors
      } else {
        selected = (selected + (key.name === 'left' ? services.length - 1 : 1)) % services.length
      }
      focus = undefined
      detail = false
    } else if (key.name === 'up' || key.name === 'down') {
      const list = filtered(),
        pos = focus ? list.indexOf(focus) : list.length - 1
      focus = list[Math.max(0, pos + (key.name === 'up' ? -1 : 1))]
    } else if (key.name === 'return') {
      detail = !detail
      if (detail) {
        focus ??= filtered().at(-1)
      }
    } else if (key.name === 'end' || key.name === 'escape') {
      focus = undefined
      detail = false
    }
    dirty = true
  }
  const resize = () => {
    dirty = true
  }
  const timer = setInterval(paint, 100)
  function close(failed = false) {
    if (closed) {
      return
    }
    closed = true
    clearInterval(timer)
    process.off('exit', restore)
    stdout.off('resize', resize)
    stdin.off('keypress', keypress)
    stdin.setRawMode(wasRaw)
    stdin.pause()
    stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l')
    if (failed) {
      for (const e of events.slice(-24)) {
        console.error('[' + e.app + ']', e.line, ...e.extra)
      }
    }
  }
  function restore() {
    close()
  }
  emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  stdin.on('keypress', keypress)
  stdin.resume()
  stdout.on('resize', resize)
  process.once('exit', restore)
  stdout.write('\x1b[?1049h\x1b[?25l')
  paint()
  return {
    close,
    ready(origin: string) {
      endpoints.set('api', origin.replace(/^https?:\/\//, '').slice(0, 19))
      boot = false
      dirty = true
    },
    attach({ name }: DevApp, child: ChildProcess) {
      active.add(name)
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) {
          continue
        }
        let last: Entry | undefined
        createInterface({ input: stream, crlfDelay: Infinity }).on('line', (raw) => {
          if (closed) {
            return
          }
          const e = parseLine(name, raw)
          if (!e.summary) {
            return
          }
          dirty = true
          if (
            last?.trace &&
            /^  (?:⚠|error:|why:|fix:|AI )/.test(e.line) &&
            last.extra.length < 8
          ) {
            last.extra.push(e.line)
            return
          }
          last = e
          const url = /\bLocal:\s+https?:\/\/([^/\s]+)/i.exec(e.line)
          if (url?.[1]) {
            endpoints.set(name, url[1].slice(0, 19))
          }
          events.push(e)
          if (events.length > 500) {
            events.shift()
          }
        })
      }
    },
  }
}
