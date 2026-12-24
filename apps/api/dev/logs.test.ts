import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { Clock, Effect } from 'effect'
import { beforeAll, describe, expect, it } from 'vitest'

import { lineReader } from '@verluma/runtime/dev-channel'

it('普通日志结束时提交未换行尾行，重复刷新不会重复输出', () => {
  const lines: string[] = []
  const read = lineReader(4, (line) => lines.push(line))
  read('甲\n乙')
  read('丙丁戊己')
  read.flush()
  read.flush()
  expect(lines).toEqual(['甲', '乙丙丁戊'])
})

describe('开发日志查询', () => {
  let file: string
  const script = join(import.meta.dirname, '../../../scripts/dev/logs.ts')
  const query = async (...args: string[]) =>
    (
      await promisify(execFile)(process.execPath, [script, '--file', file, '--json', ...args], {
        encoding: 'utf8',
      })
    ).stdout.trim()
  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-logs-'))
    file = join(dir, 'events.ndjson')
    const cleanup = () => rm(dir, { recursive: true, force: true })
    try {
      const timestamp = Temporal.Instant.fromEpochMilliseconds(
        Effect.runSync(Clock.currentTimeMillis),
      ).toString()
      const events = [
        { otelTraceId: 'otel-1', requestId: 'req', statusCode: 404 },
        { requestId: 'req2', fields: { connectionTimedOut: true } },
        { kind: 'job', fields: { runId: 'run', attempt: 2 } },
        { kind: 'job', fields: { runId: 'run2', attempt: 1 } },
        { timestamp: '2001-01-01T00:00:00Z', errorTag: 'Error', warnings: ['警告'] },
      ]
      await writeFile(
        file,
        events
          .map((event, index) =>
            JSON.stringify({
              kind: 'http',
              timestamp,
              traceId: 'biz-' + index,
              dbQueries: 0,
              durationMs: 1,
              txDurationMs: 0,
              warnings: [],
              ...event,
            }),
          )
          .join('\n'),
      )
    } catch (error) {
      await cleanup()
      throw error
    }
    return cleanup
  })

  it.each([
    { args: ['--trace', 'otel-'], expected: ['biz-0'] },
    { args: ['--trace', 'biz-', '--request', 'req'], expected: ['biz-0'] },
    { args: ['--run', 'run'], expected: ['biz-2'] },
    { args: ['--issues', '--since', '5m'], expected: ['biz-0', 'biz-1', 'biz-2'] },
    { args: ['--warnings'], expected: ['biz-0', 'biz-2'] },
    { args: ['--errors'], expected: ['biz-1', 'biz-4'] },
  ])(
    '筛选 $args',
    async ({ args, expected }) => {
      const output = await query(...args)
      expect(output.split('\n').map((line) => JSON.parse(line).traceId)).toEqual(expected)
    },
    15000,
  )

  it('统计全部记录的异常分级', async () => {
    expect(JSON.parse(await query('--summary'))).toMatchObject({ total: 5, errors: 2, warnings: 2 })
  }, 15000)
})
