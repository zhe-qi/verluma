import { ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'

import { expect, it, vi } from 'vitest'

import { devServices } from '../../../scripts/dev/dev-services.ts'
import { devHistory } from '../../../scripts/dev/dev-session.ts'

vi.mock('node:child_process', { spy: true })

it('开发入口直接显示帮助，不需要启动工作区', async () => {
  const { stdout: result } = await promisify(execFile)(
    process.execPath,
    [join(import.meta.dirname, '../../../scripts/dev/start.ts'), '--help'],
    { encoding: 'utf8' },
  )
  expect(result).toContain('pnpm dev')
  expect(result).toContain('restart')
})

it('按完整标识获取当前会话的摘要、正文和跨度，并按时清理', () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1)
  try {
    const history = devHistory()
    const entries = [
      { type: 'detail', requestId: 'a' },
      { type: 'span', otelTraceId: 'otel-a' },
      { type: 'summary', requestId: 'a', traceId: 'trace', otelTraceId: 'otel-a' },
      { type: 'detail', requestId: 'b' },
      { type: 'summary', requestId: 'b', traceId: 'trace', otelTraceId: 'otel-b' },
    ]
    for (const entry of entries) {
      history.append(entry.type, JSON.stringify(entry))
    }
    expect(history.query('inspect', 'a')).toEqual(entries.slice(0, 3))
    expect(history.query('trace', 'otel-a')).toEqual(entries.slice(0, 3))
    expect(history.query('trace', 'trace')).toEqual(entries)
    expect(history.query('trace', 'tra')).toEqual([])
    clock.mockReturnValue(600002)
    expect(history.query('inspect', 'a')).toEqual([])
  } finally {
    clock.mockRestore()
  }
})

it('单个客户端失败时保留其他进程，重启只创建目标客户端', async () => {
  const children: ChildProcess[] = []
  const mock = vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new ChildProcess(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    children.push(child)
    return child
  })
  try {
    const publish = vi.fn<Parameters<typeof devServices>[4]>()
    const manager = devServices(
      ['admin', 'web'].map((name) => ({ name, packageName: name })),
      [],
      'test',
      {},
      publish,
    )
    await manager.control('start', 'all')
    for (const child of children) {
      child.emit('spawn')
    }
    children[0]!.stdout!.emit('data', 'Local: http://localhost:5173/\n')
    children[1]!.stderr!.emit('data', '最后一条错误')
    children[1]!.stderr!.emit('end')
    children[1]!.emit('close', 1)
    expect(manager.status()).toMatchObject([
      { state: 'ready', address: 'http://localhost:5173' },
      { state: 'failed' },
    ])
    expect(publish).toHaveBeenCalledWith(
      'web',
      'log',
      expect.objectContaining({ line: '最后一条错误' }),
    )
    await manager.control('restart', 'web')
    expect(children).toHaveLength(3)
    expect(manager.status()).toMatchObject([{ state: 'ready' }, { state: 'starting' }])
    await expect(manager.control('restart', 'missing')).rejects.toThrow('有效')
  } finally {
    mock.mockRestore()
  }
})

it('API 子进程异常退出后自动重试，正常退出后停止', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-retry-'))
  // 只替代 --serve 子进程，保留真实的父进程、退出码和重试计时。
  const fixture = `
    import { existsSync, writeFileSync } from 'node:fs'
    if (process.argv.includes('--serve')) {
      console.log('serve-attempt')
      if (existsSync('retried')) process.exit(0)
      writeFileSync('retried', '')
      process.exit(1)
    }
  `
  try {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'data:text/javascript,' + encodeURIComponent(fixture),
        join(import.meta.dirname, 'dev.ts'),
      ],
      { cwd: dir, timeout: 15000 },
    )
    expect(stdout.match(/serve-attempt/g)).toHaveLength(2)
    expect(stderr).toContain('1 秒后重试')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)
