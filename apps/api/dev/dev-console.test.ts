import { expect, it } from 'vitest'

import { createWideEventCollector, formatDevWideEvent } from '@verluma/runtime'

import { fit, parseLine } from '../../../scripts/dev/dev-console.ts'
import { devApps } from '../../../scripts/dev/workspace.ts'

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

it('从运行时实际输出提取请求指标和追踪标识，保留普通客户端日志', () => {
  const collector = createWideEventCollector({
    kind: 'http',
    traceId: 'test-id',
    startedAtMs: 1000,
    method: 'POST',
    path: '/api/users',
  })
  collector.set({ statusCode: 500 })
  const event = { ...collector.finalize(1080), dbQueries: 3, txDurationMs: 45 }
  for (const color of [false, true]) {
    const line = formatDevWideEvent(event, { color })
    expect(parseLine('api', line)).toMatchObject({
      summary: 'POST /api/users',
      status: '500',
      ms: '80',
      db: '3',
      tx: '45',
      trace: 'test-id',
    })
    expect(parseLine('web', line).trace).toBeUndefined()
  }
})

it('终端内容去除控制序列，中文按列裁剪', () => {
  expect(parseLine('web', '\x1b[2J启动\x1b[0m').summary).toBe('启动')
  expect(fit('开发A', 3)).toBe('开 ')
})
