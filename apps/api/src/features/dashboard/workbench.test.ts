import { randomUUID } from 'node:crypto'
import process from 'node:process'

import { eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  type WorkbenchView,
  type SaveWorkbenchInput,
  workbenchEntries,
  workbenchBoard,
} from '@verluma/contract'
import { users, workbenchSelections, workbenchVersions } from '@verluma/db/schema'

import {
  workbench,
  workbenchPreview,
  workbenchHistory,
  workbenchReceipt,
  saveWorkbench,
  selectWorkbench,
} from './service.ts'

function edit(
  view: WorkbenchView,
  edits: SaveWorkbenchInput['edits'] = [{ op: 'range', range: '7d' }],
): SaveWorkbenchInput {
  return {
    requestId: randomUUID(),
    sourceVersionId: view.versionId,
    revision: view.revision,
    presetRevision: view.presetRevision,
    mode: 'select',
    edits,
  }
}

const actor = () => ({
  id: randomUUID(),
  name: '工作台测试',
  isSuperAdmin: false,
  isDisabled: false,
  email: null,
  departmentId: null,
  roles: [],
})
const pg = process.env['VERLUMA_TEST_WORKBENCH_POSTGRES_URL']
const history = () => workbenchHistory({ page: 1, pageSize: 20 })

function fixture<A, E, R>(program: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const db = yield* DbService
    const user = actor()
    // 避免尚未迁移的测试库先插入账号，再因缺少工作台表而无法清理。
    yield* db.use((d) => d.select().from(workbenchSelections).limit(0))
    yield* db.use((d) => d.select().from(workbenchVersions).limit(0))
    yield* db.use((d) =>
      d.insert(users).values({ id: user.id, name: user.name, username: user.id }),
    )
    return yield* program.pipe(
      Effect.provideService(CurrentActor, user),
      Effect.ensuring(
        Effect.gen(function* () {
          yield* db.use((d) =>
            d.delete(workbenchSelections).where(eq(workbenchSelections.userId, user.id)),
          )
          yield* db.use((d) =>
            d.delete(workbenchVersions).where(eq(workbenchVersions.userId, user.id)),
          )
          yield* db.use((d) => d.delete(users).where(eq(users.id, user.id)))
        }).pipe(Effect.orDie),
      ),
    )
  })
}

describe.skipIf(!pg)('真实 PostgreSQL 个人工作台并发', () => {
  it('首次不同请求仅一个成功，同键重放不重复选用，失败无孤立版本', () =>
    Effect.runPromise(
      fixture(
        Effect.gen(function* () {
          const start = yield* workbench()
          const pair = [edit(start), edit(start)]
          const responses = yield* Effect.all(
            pair.map((input) =>
              saveWorkbench(input).pipe(
                Effect.match({ onSuccess: (result) => result, onFailure: (error) => error.status }),
              ),
            ),
            { concurrency: 2 },
          )
          expect(responses).toContain(409)
          expect((yield* history()).total).toBe(1)
          const input = pair[responses.findIndex((row) => typeof row !== 'number')]!
          const saved = yield* saveWorkbench(input)
          expect(responses).toContainEqual(saved)
          const restored = yield* selectWorkbench({ versionId: null, revision: saved.revision })
          const same = edit(restored)
          const concurrent = yield* Effect.all([saveWorkbench(same), saveWorkbench(same)], {
            concurrency: 2,
          })
          expect(concurrent[0]).toEqual(concurrent[1])
          expect((yield* history()).total).toBe(2)
        }),
      ).pipe(Effect.provide(Layer.merge(DbService.layerPostgres(pg!), AuthzService.layer))),
    ))
})

describe('工作台版本与归属', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(async () => {
    await harness.close()
  })
  const layer = () => Layer.merge(harness.dbLayer, AuthzService.layer)
  it('预览、回退、分支、另存、冲突重放及只读保护', () =>
    Effect.runPromise(
      fixture(
        Effect.gen(function* () {
          const start = yield* workbench()
          expect(start).toMatchObject({ versionId: null, revision: 0 })
          expect((yield* history()).total).toBe(0)
          const input = edit(start)
          const saved = yield* saveWorkbench(input)
          expect(yield* workbenchReceipt(input.requestId)).toEqual(saved)
          expect((yield* workbenchPreview({ versionId: null })).versionId).toBeNull()
          expect((yield* workbench()).versionId).toBe(saved.versionId)
          const old = yield* selectWorkbench({ versionId: null, revision: 1 })
          expect(
            (yield* Effect.flip(selectWorkbench({ versionId: saved.versionId, revision: 1 })))
              .status,
          ).toBe(409)
          expect(yield* saveWorkbench(input)).toEqual(saved)
          expect((yield* Effect.flip(saveWorkbench({ ...input, mode: 'history' }))).status).toBe(
            409,
          )
          expect((yield* Effect.flip(saveWorkbench(edit(start)))).status).toBe(409)
          const copy = yield* saveWorkbench({ ...edit(start), mode: 'history' })
          expect(copy).toMatchObject({ selected: false, revision: old.revision })
          expect(yield* workbench()).toEqual(old)
          const current = yield* selectWorkbench({
            versionId: saved.versionId,
            revision: old.revision,
          })
          const branch = yield* saveWorkbench(edit(current, [{ op: 'range', range: '90d' }]))
          expect(branch.sourceVersionId).toBe(saved.versionId)
          expect((yield* workbenchHistory({ page: 2, pageSize: 1 })).items[0]?.versionId).toBe(
            copy.versionId,
          )
          expect(
            (yield* fixture(Effect.flip(workbenchPreview({ versionId: copy.versionId })))).status,
          ).toBe(404)
          expect(
            (yield* fixture(
              Effect.flip(selectWorkbench({ versionId: copy.versionId, revision: 0 })),
            )).status,
          ).toBe(404)
          expect(
            (yield* fixture(Effect.flip(saveWorkbench({ ...edit(current), mode: 'history' }))))
              .status,
          ).toBe(404)
          expect(yield* fixture(workbenchReceipt(input.requestId))).toBeNull()
          const view = yield* workbench()
          const db = yield* DbService
          const rollback = edit(view)
          yield* Effect.flip(
            db.withTransaction(
              saveWorkbench(rollback).pipe(Effect.andThen(appError('BAD_REQUEST'))),
            ),
          )
          expect(yield* workbenchReceipt(rollback.requestId)).toBeNull()
          expect(yield* workbench()).toEqual(view)
          vi.stubEnv('WORKBENCH_READ_ONLY', 'true')
          yield* Effect.gen(function* () {
            expect((yield* workbench()).readOnly).toBe(true)
            expect(yield* saveWorkbench(input)).toEqual(saved)
            expect((yield* Effect.flip(saveWorkbench(rollback))).status).toBe(400)
            expect(
              (yield* Effect.flip(selectWorkbench({ revision: view.revision, versionId: null })))
                .status,
            ).toBe(400)
          }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
          expect(yield* workbench()).toEqual(view)
          expect((yield* history()).total).toBe(3)
        }),
      ).pipe(Effect.provide(layer())),
    ))
  it('实时撤权后隐藏原始配置，重建保留隐藏项，明确删除只影响指定项', () =>
    Effect.runPromise(
      fixture(
        Effect.gen(function* () {
          const db = yield* DbService
          const { id } = yield* CurrentActor
          const elevate = (flag: boolean) =>
            db.use((d) => d.update(users).set({ isSuperAdmin: flag }).where(eq(users.id, id)))
          yield* elevate(true)
          const start = yield* workbench()
          const saved = yield* saveWorkbench(edit(start))
          const original = yield* workbench()
          yield* elevate(false)
          const hidden = yield* workbench()
          const entries = workbenchEntries(hidden.definition)
          expect(entries.length).toBeGreaterThan(0)
          expect(entries.every((row) => row.card.type === 'Hidden')).toBe(true)
          expect(JSON.stringify(hidden.definition)).not.toContain('activeUsers')
          expect(
            (yield* Effect.flip(saveWorkbench(edit(hidden, [{ op: 'remove', id: 'card1' }]))))
              .status,
          ).toBe(400)
          expect(
            (yield* Effect.flip(
              saveWorkbench(edit(hidden, [{ op: 'removeHidden', id: 'hidden-23' }])),
            )).status,
          ).toBe(400)
          yield* saveWorkbench(
            edit(hidden, [
              {
                op: 'rebuild',
                cards: [
                  {
                    id: 'fresh',
                    card: {
                      type: 'Trend',
                      props: { range: 'shared', scope: 'personal', width: 'full' },
                    },
                  },
                ],
              },
            ]),
          )
          const next = yield* workbench()
          expect(
            (yield* Effect.flip(
              saveWorkbench(edit(next, [{ op: 'removeHidden', id: entries[0]!.id }])),
            )).status,
          ).toBe(400)
          yield* saveWorkbench(
            edit(next, [{ op: 'removeHidden', id: workbenchEntries(next.definition)[0]!.id }]),
          )
          yield* elevate(true)
          const recovered = workbenchEntries((yield* workbench()).definition)
          expect(recovered.slice(0, -1)).toEqual(workbenchEntries(original.definition).slice(1))
          expect((yield* workbenchPreview({ versionId: saved.versionId })).definition).toEqual(
            original.definition,
          )
        }),
      ).pipe(Effect.provide(layer())),
    ))
  it('无变化与无效请求不占额度，第十一次写入限流但可重放', () =>
    Effect.runPromise(
      fixture(
        Effect.gen(function* () {
          const start = yield* workbench()
          const same = edit(start, [
            { op: 'range', range: workbenchBoard(start.definition).props.range },
          ])
          expect((yield* Effect.flip(saveWorkbench(same))).status).toBe(400)
          expect((yield* Effect.flip(saveWorkbench({ ...same, edits: [] }))).status).toBe(400)
          const first = edit(start)
          const saved = yield* saveWorkbench(first)
          yield* Effect.forEach(Array.from({ length: 9 }), () =>
            saveWorkbench({ ...edit(start), mode: 'history' }),
          )
          expect(
            (yield* Effect.flip(saveWorkbench({ ...edit(start), mode: 'history' }))).status,
          ).toBe(429)
          expect(yield* saveWorkbench(first)).toEqual(saved)
          expect((yield* history()).total).toBe(10)
        }),
      ).pipe(Effect.provide(layer())),
    ))
})
