import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

import { Effect, Exit, ManagedRuntime, Scope } from 'effect'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEffectTask, HatchetService } from '../src/infra/hatchet.layer.ts'
import { embeddedHatchetLayer } from './hatchet-embedded.ts'

it.skipIf(process.env.VERLUMA_TEST_HATCHET_EMBEDDED !== '1')(
  '离线冷启动、真实 Worker 重试、引擎重启后恢复未消费任务和定时触发',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'verluma-hatchet-engine-'))
    const attempts: { id: string; attempt: number; runId: string }[] = []
    let cronCount = 0
    const failures: unknown[] = []
    const retry = defineEffectTask({
      name: 'embedded-check-retry',
      inputSchema: z.object({ id: z.string() }),
      retries: 1,
      run: ({ id }, ctx) =>
        Effect.gen(function* () {
          // 引擎内部重新分配也会增加 retryCount。每个业务 run 必须真实失败一次再成功。
          const first = !attempts.some((entry) => entry.id === id)
          attempts.push({ id, attempt: ctx.attempt, runId: ctx.runId })
          if (first) {
            return yield* Effect.fail(new Error('本次验收模拟瞬时故障'))
          }
          return { ok: true }
        }),
    })
    const scheduled = defineEffectTask({
      name: 'embedded-check-scheduled',
      inputSchema: z.object({}),
      onCrons: ['* * * * *'],
      run: () => Effect.sync(() => ({ count: ++cronCount })),
    })
    async function open(
      check: (
        enqueue: (id: string) => Promise<{ readonly runId: string }>,
        stop: () => Promise<void>,
      ) => Promise<void>,
    ) {
      const runtime = ManagedRuntime.make(embeddedHatchetLayer(directory))
      const scope = Scope.makeUnsafe('sequential')
      try {
        const service = await runtime.runPromise(HatchetService)
        expect(service.outboxDeliveryEnabled).toBe(true)
        await runtime.runPromise(
          Scope.provide(
            service.startWorker({
              workerName: 'embedded-check-worker',
              tasks: [retry, scheduled],
              runtime,
              wideEventSink: { emit: () => Effect.void },
              onUnexpectedExit: (info) => failures.push(info),
            }),
            scope,
          ),
        )
        await check(
          (id) => runtime.runPromise(service.runNoWait(retry, { id })),
          () => Effect.runPromise(Scope.close(scope, Exit.void)),
        )
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
        await runtime.dispose()
      }
      await expect(readFile(directory + '.running')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(join(directory, 'data', 'postmaster.pid'))).rejects.toMatchObject({
        code: 'ENOENT',
      })
      expect(failures).toEqual([])
    }
    vi.stubEnv('VERLUMA_HATCHET_OFFLINE', '1')
    vi.stubEnv('HATCHET_CLIENT_LOG_LEVEL', 'ERROR')
    try {
      let pendingRun = ''
      await open(async (enqueue, stop) => {
        const { runId } = await enqueue('initial')
        await expect.poll(() => attempts.length, { timeout: 30_000 }).toBe(2)
        expect(attempts).toEqual([
          { id: 'initial', runId, attempt: 1 },
          { id: 'initial', runId, attempt: 2 },
        ])
        await stop()
        pendingRun = (await enqueue('pending')).runId
        expect(pendingRun).not.toEqual(runId)
        expect(attempts).toHaveLength(2)
      })
      cronCount = 0
      await open(async () => {
        await expect.poll(() => attempts.length, { timeout: 60_000 }).toBe(4)
        await expect.poll(() => cronCount, { timeout: 85_000 }).toBeGreaterThan(0)
        const first = attempts[2]!.attempt
        expect(first).toBeGreaterThanOrEqual(1)
        expect(attempts.slice(2)).toEqual([
          { id: 'pending', runId: pendingRun, attempt: first },
          { id: 'pending', runId: pendingRun, attempt: first + 1 },
        ])
      })
    } finally {
      vi.unstubAllEnvs()
      await rm(directory, { recursive: true, force: true })
    }
  },
  320_000,
)
