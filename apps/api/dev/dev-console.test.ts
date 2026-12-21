import { once } from 'node:events'
import { createConnection } from 'node:net'
import { Writable } from 'node:stream'

import { afterEach, expect, it, vi } from 'vitest'

import { createWideEventCollector } from '@verluma/runtime'
import { encodeEvent, eventWriter, lineReader } from '@verluma/runtime/dev-channel'

import { cleanLine, listenForApi } from '../../../scripts/dev/dev-console.ts'
import { devApps } from '../../../scripts/dev/workspace.ts'
import {
  connectDevEvents,
  devDetails,
  emitDevSummary,
  linkDevTasks,
} from '../src/infra/dev-events.ts'

afterEach(() => vi.unstubAllEnvs())

it('仅发现工作区应用的 dev 任务，保留实际包名', () => {
  expect(
    devApps({
      packages: {
        'apps/new-client': { name: '@demo/site' },
        'libs/ui': { name: '@demo/ui' },
        '.': { name: 'demo' },
      },
      tasks: {
        dev: { package: '.', name: 'dev' },
        client: { package: 'apps/new-client', name: 'dev' },
        build: { package: 'apps/new-client', name: 'build' },
        lib: { package: 'libs/ui', name: 'dev' },
      },
    }),
  ).toEqual([{ name: 'new-client', packageName: '@demo/site' }])
})

it('终端文本过滤控制序列与双向覆盖，分块时保留中文，不用彩色日志推断请求', () => {
  const lines: string[] = []
  const read = lineReader(8, (line) => lines.push(cleanLine(line)))
  read('启动\n过长的一行')
  read('会截断并丢掉尾部')
  read('尾部\n✓ GET\n')
  expect(lines).toEqual(['启动', '过长的一行会截断', '✓ GET'])
  expect(cleanLine('\x1b[2J启\u202e动\x1b[0m')).toBe('启 动')
})

it('写端停读时有界，优先保留摘要并在恢复后补报丢弃计数', async () => {
  const frames: string[] = []
  const output = new Writable({
    highWaterMark: 1024,
    write(chunk, _, callback) {
      frames.push(chunk.toString())
      setImmediate(callback)
    },
  })
  const write = eventWriter(output, 'test')
  const large = encodeEvent('test', 'api', 'detail', { body: 'x'.repeat(32000) })
  for (let i = 0; i < 1000; i++) {
    write('detail', large)
  }
  write('summary', encodeEvent('test', 'api', 'summary', { statusCode: 201 }))
  expect(output.writableLength).toBeLessThan(100000)
  await once(output, 'drain')
  output.end()
  await once(output, 'finish')
  expect(frames.map((line) => JSON.parse(line))).toMatchObject([
    { type: 'detail' },
    { type: 'detail' },
    { type: 'detail' },
    { type: 'summary', statusCode: 201 },
    { type: 'dropped', count: 997 },
  ])
})

it('开发管道校验会话与协议，隔离原始路径、凭据、异常内容和其他进程', async () => {
  const frames: string[] = []
  const server = await listenForApi('session', (_, line) => frames.push(line))
  const { VERLUMA_DEV_SOCKET: path, VERLUMA_DEV_TICKET: ticket } = server.env
  const bad = createConnection(path)
  bad.write('1 wrong\n')
  await once(bad, 'close')
  const old = createConnection(path)
  old.write('1 ' + ticket.slice(0, 32) + '\n')
  await once(old, 'data')
  old.write('{"v":0,"session":"session"}\n')
  await once(old, 'close')
  vi.stubEnv('VERLUMA_DEV_SESSION', 'session')
  vi.stubEnv('VERLUMA_DEV_SOCKET', path)
  vi.stubEnv('VERLUMA_DEV_TICKET', ticket)
  vi.stubEnv('NODE_ENV', 'production')
  expect(connectDevEvents()).toBeUndefined()
  vi.stubEnv('NODE_ENV', 'development')
  const close = connectDevEvents()
  const event = createWideEventCollector({
    kind: 'http',
    method: 'GET',
    path: '/token/hidden-marker',
    route: '/token/:id',
    startedAtMs: 100,
    requestId: 'server-id',
    traceId: 'shared',
  })
  event.addField('secret', 'hidden-marker')
  event.recordError({ errorTag: 'hidden-marker', errorCode: 'hidden-marker', why: 'hidden-marker' })
  const summary = event.finalize(150)
  try {
    await vi.waitFor(() => expect(devDetails()).toBe(true))
    expect(emitDevSummary(summary)).toBe(true)
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    expect(JSON.parse(frames[0]!)).toMatchObject({
      v: 1,
      session: 'session',
      type: 'summary',
      app: 'api',
      requestId: 'server-id',
      traceId: 'shared',
      level: 'error',
      path: '/token/:id',
    })
    expect(frames[0]).not.toContain('hidden-marker')
    linkDevTasks(event.requestId, [{ id: 'enqueued' }])
    const job = createWideEventCollector({
      kind: 'job',
      traceId: 'shared',
      startedAtMs: 150,
      jobName: 'demo',
    })
    job.addFields({ outboxEventId: 'enqueued', runId: 'run-1', attempt: 2 })
    job.recordError({ errorTag: 'AppError', errorCode: 'VALIDATION_ERROR', why: 'hidden-marker' })
    emitDevSummary(job.finalize(160))
    job.addField('outboxEventId', 'other')
    emitDevSummary(job.finalize(170))
    await vi.waitFor(() => expect(frames).toHaveLength(3))
    expect(JSON.parse(frames[1]!)).toMatchObject({
      originRequestId: 'server-id',
      runId: 'run-1',
      attempt: 2,
      errorMessage: '请求参数校验失败',
    })
    expect(frames[1]).not.toContain('hidden-marker')
    expect(JSON.parse(frames[2]!)).not.toHaveProperty('originRequestId')
  } finally {
    server.close()
    close?.()
  }
  await vi.waitFor(() => expect(devDetails()).toBe(false))
  expect(emitDevSummary(summary)).toBe(false)
})
