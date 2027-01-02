import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { Effect, Fiber } from 'effect'
import { expect, it, vi } from 'vitest'

import { type MemoryProvider, preferenceLabels } from '#infra/context-engine/hindsight'
import { DbService } from '#infra/db.layer'
import { SessionStoreService } from '#infra/session-store'
import { CurrentRequestContext } from '#shared/request-context'
import { identity, publishedHarness } from '#testing/context-engine/published-harness'
import { ChangeAiMemorySchema } from '@verluma/contract'

import { personalMemory } from './ai.service.ts'

function provider() {
  const documents = new Map<string, string>()
  const remote = {
    retain: vi.fn<MemoryProvider['retain']>(async (bank, document) => {
      documents.set(bank, document)
    }),
    remove: vi.fn<MemoryProvider['remove']>(async (bank, document) => {
      if (documents.get(bank) === document) {
        documents.delete(bank)
      }
    }),
    recall: vi.fn<MemoryProvider['recall']>(async (bank) => [documents.get(bank) ?? '']),
  }
  return { remote, memory: personalMemory(remote, new Set(['private'])) }
}

it('偏好请求不允许指定主体、记忆库、文档键或附加正文', () => {
  for (const extra of [
    { userId: 'other' },
    { bank: 'shared' },
    { document: 'key' },
    { content: '已付款' },
    { change: '已付款' },
  ]) {
    expect(
      ChangeAiMemorySchema.safeParse({ expectedVersion: 0, change: 'table', ...extra }).success,
    ).toBe(false)
  }
})

const dbOptions = { timeout: 15_000 }

it('仅本人可跨会话召回已同步偏好，每次使用都复核权限和版本', dbOptions, async () => {
  const { remote, memory } = provider()
  await Effect.runPromise(
    publishedHarness(
      Effect.gen(function* () {
        const a = yield* identity(['ai:use'])
        const b = yield* identity(['ai:use'])
        const db = yield* DbService
        const sessionId = randomUUID()
        yield* db.executeRows(
          sql`INSERT INTO "session"(id,user_id,token,expires_at) VALUES (${sessionId},${a.id},${randomUUID()},clock_timestamp()+interval '1 hour')`,
        )
        const recall = memory.recall('private', ['table', 'list'])
        expect(yield* a.as(memory.command('记住已付款'))).toContain('只支持')
        expect((yield* a.as(memory.get)).version).toBe(0)
        expect(yield* a.as(memory.command('记住对比时优先使用表格'))).toContain('等待')
        expect(yield* a.as(recall)).toBeUndefined()
        expect(remote.retain).not.toHaveBeenCalled()
        expect((yield* memory.synchronize()).processed).toBe(1)
        expect(remote.retain).toHaveBeenCalledTimes(1)
        const [bank, document, label] = remote.retain.mock.calls[0]!
        expect([bank, document]).not.toContain(a.id)
        expect(label).toBe(preferenceLabels.table)
        expect((yield* a.as(memory.get)).status).toBe('saved')
        expect(yield* a.as(memory.recall('denied', ['table']))).toBeUndefined()
        expect(yield* a.as(memory.recall('private', ['examples']))).toBeUndefined()
        expect(yield* b.as(recall)).toBeUndefined()
        expect(remote.recall).not.toHaveBeenCalled()
        const candidate = yield* a.as(
          Effect.gen(function* () {
            const request = yield* CurrentRequestContext
            return yield* recall.pipe(
              Effect.provideService(CurrentRequestContext, { ...request!, sessionId }),
            )
          }),
        )
        expect(candidate).toEqual({ document, preference: 'table', version: 1 })
        expect(yield* a.as(memory.validate(candidate!, 'private'))).toBe(label)
        expect(yield* b.as(memory.validate(candidate!, 'private'))).toBeUndefined()
        expect(yield* a.as(memory.command('我的长期偏好是什么'))).toContain(label)
        yield* b.as(memory.change({ expectedVersion: 0, change: 'list' }))
        yield* memory.synchronize()
        expect(remote.retain.mock.calls[1]![0]).not.toBe(bank)
        remote.recall.mockResolvedValueOnce([document])
        expect(yield* b.as(recall)).toBeUndefined()
        expect((yield* b.as(recall))?.preference).toBe('list')
        expect(
          (yield* a.as(memory.change({ expectedVersion: 0, change: 'list' }).pipe(Effect.result)))
            ._tag,
        ).toBe('Failure')
        yield* a.as(memory.change({ expectedVersion: 1, change: 'pause' }))
        expect(yield* a.as(memory.validate(candidate!, 'private'))).toBeUndefined()
        expect(yield* a.as(recall)).toBeUndefined()
        yield* a.as(memory.change({ expectedVersion: 2, change: 'resume' }))
        expect(yield* a.as(memory.validate(candidate!, 'private'))).toBeUndefined()
        const resumed = yield* a.as(recall)
        expect(resumed?.version).toBe(3)
        yield* db.executeRows(sql`UPDATE roles SET permissions=ARRAY['ai:use'] WHERE id=${a.role}`)
        expect(yield* a.as(memory.validate(resumed!, 'private'))).toBeUndefined()
        expect(yield* a.as(recall)).toBeUndefined()
        yield* db.executeRows(
          sql`UPDATE memory_sources SET next_attempt=clock_timestamp() WHERE user_id=${a.id}`,
        )
        yield* memory.synchronize()
        expect(remote.remove.mock.calls[0]?.slice(0, 2)).toEqual([bank, document])
        expect(yield* a.as(memory.get)).toMatchObject({
          available: false,
          preference: null,
          cleanupPending: false,
        })
      }).pipe(Effect.provide(SessionStoreService.layer)),
    ),
  )
})

it('远端中断时复用同一文档键，旧版清理确认后才可同步新版，关闭时仍能撤销', dbOptions, async () => {
  const { remote, memory } = provider()
  const off = personalMemory(undefined, new Set())
  await Effect.runPromise(
    publishedHarness(
      Effect.gen(function* () {
        const a = yield* identity(['ai:use'])
        const db = yield* DbService
        const retry = db.executeRows(sql`UPDATE memory_sources SET next_attempt=clock_timestamp()`)
        yield* a.as(memory.change({ expectedVersion: 0, change: 'table' }))
        remote.retain.mockRejectedValueOnce(new Error('离线'))
        yield* memory.synchronize()
        expect((yield* a.as(memory.get)).status).toBe('pending')
        yield* retry
        yield* memory.synchronize()
        expect(remote.retain.mock.calls[1]?.slice(0, 2)).toEqual(
          remote.retain.mock.calls[0]?.slice(0, 2),
        )
        remote.recall.mockRejectedValueOnce(new Error('离线'))
        expect(yield* a.as(memory.recall('private', ['table']))).toBeUndefined()
        remote.recall.mockRejectedValueOnce(new Error('离线'))
        expect(yield* a.as(memory.command('查看我的长期偏好'))).toContain('未能')
        yield* a.as(memory.change({ expectedVersion: 1, change: 'examples' }))
        remote.remove.mockRejectedValueOnce(new Error('离线'))
        yield* memory.synchronize()
        expect(yield* a.as(memory.get)).toMatchObject({ status: 'pending', cleanupPending: true })
        expect((yield* memory.synchronize()).processed).toBe(0)
        yield* retry
        yield* memory.synchronize()
        yield* memory.synchronize()
        expect(remote.retain.mock.calls[2]?.[1]).not.toBe(remote.retain.mock.calls[0]?.[1])
        expect(yield* a.as(memory.get)).toMatchObject({
          status: 'saved',
          preference: 'examples',
          cleanupPending: false,
        })
        expect(yield* a.as(off.command('删除我的长期偏好'))).toContain('清理尚未确认')
        expect(yield* a.as(memory.recall('private', ['examples']))).toBeUndefined()
        expect((yield* off.synchronize()).processed).toBe(0)
        expect((yield* a.as(off.get)).cleanupPending).toBe(true)
        yield* memory.synchronize()
        expect(yield* a.as(memory.get)).toMatchObject({
          status: 'empty',
          preference: null,
          cleanupPending: false,
        })
        expect(
          yield* db.executeRows(
            sql`SELECT document FROM memory_sources WHERE preference IS NOT NULL`,
          ),
        ).toEqual([])
      }).pipe(Effect.provide(SessionStoreService.layer)),
    ),
  )
})

it.each([true, false])(
  '写入租约过期后才收到回执，必须再次清理（删除回执先到 %s）',
  dbOptions,
  async (removeFirst) => {
    const removed = Promise.withResolvers<void>()
    const confirm = Promise.withResolvers<void>()
    const { remote, memory } = provider()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    remote.remove.mockImplementationOnce(async () => {
      removed.resolve()
      await confirm.promise
    })
    remote.retain.mockImplementationOnce(async () => {
      started.resolve()
      await finish.promise
    })
    await Effect.runPromise(
      publishedHarness(
        Effect.gen(function* () {
          const a = yield* identity(['ai:use'])
          const db = yield* DbService
          yield* a.as(memory.change({ expectedVersion: 0, change: 'table' }))
          const running = yield* Effect.forkChild(memory.synchronize())
          yield* Effect.promise(() => started.promise)
          yield* a.as(memory.change({ expectedVersion: 1, change: 'delete' }))
          expect((yield* memory.synchronize()).processed).toBe(0)
          yield* db.executeRows(sql`UPDATE memory_sources SET next_attempt=clock_timestamp()`)
          const removing = yield* Effect.forkChild(memory.synchronize())
          yield* Effect.promise(() => removed.promise)
          if (removeFirst) {
            confirm.resolve()
            yield* Fiber.join(removing)
            expect((yield* a.as(memory.get)).cleanupPending).toBe(false)
          }
          finish.resolve()
          yield* Fiber.join(running)
          if (!removeFirst) {
            confirm.resolve()
            yield* Fiber.join(removing)
          }
          expect(yield* a.as(memory.get)).toMatchObject({ status: 'empty', cleanupPending: true })
          yield* memory.synchronize()
          expect(remote.remove).toHaveBeenCalledTimes(2)
          expect((yield* a.as(memory.get)).cleanupPending).toBe(false)
        }).pipe(Effect.provide(SessionStoreService.layer)),
      ),
    )
  },
)
