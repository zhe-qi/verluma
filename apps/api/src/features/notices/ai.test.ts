import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { CreateNoticeInputSchema } from '@verluma/contract'
import { notices } from '@verluma/db/schema'

import { agentQuery } from './agent.ts'
import { createAiCapabilities, noticeForm } from './ai.ts'
import { createNoticeRepo } from './repo.ts'

it('只有明确创建并持久化公告草稿的请求可进入写卡确认', () => {
  const accept = createAiCapabilities().writeTools!.find(
    (tool) => tool.name === 'createNoticeDraft',
  )!.acceptIntent!
  for (const text of [
    '请创建并保存系统公告草稿',
    '读取页面选中项后创建并保存公告草稿',
    '请把公告保存为草稿',
    '请创建一条系统公告草稿，不要发布',
    '/tool createNoticeDraft {"title":"检查"}',
  ]) {
    assert.isTrue(accept(text), text)
  }
  for (const text of [
    '请拟一条系统公告',
    '先填给我看',
    '不要创建公告草稿',
    '请创建公告草稿，但先别保存',
    '创建公告草稿，暂时不需要保存',
    '请创建公告草稿，只要预览',
    '创建公告草稿的方法',
    '可以创建公告草稿吗？',
    '请创建公告草稿，先预填即可',
    '/tool createNoticeDraft 不要保存',
  ]) {
    assert.isFalse(accept(text), text)
  }
})

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it.effect('预填不写公告，核验只接受本人本次新增的未发布草稿及保存后的正文', () => {
  const actorId = randomUUID()
  return harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const fields = yield* noticeForm.prepare({ title: '预填', content: '待确认' })
        assert.isFalse(noticeForm.schema.safeParse({ ...fields, publishNow: true }).success)
        assert.equal(yield* db.use((d) => d.$count(notices)), 0)
        const values = { title: '确认', content: '人工修改正文' }
        const saved = yield* createNoticeRepo(
          CreateNoticeInputSchema.parse(values),
          { targetRoleIds: [], targetDepartmentIds: [] },
          actorId,
        )
        const { id } = saved
        const updatedAt = saved.updatedAt.toString()
        assert.deepEqual(yield* agentQuery.execute({ id }), { id, status: 'draft', updatedAt })
        const receipt = { fields, id, updatedAt, values, startedAt: updatedAt }
        assert.isTrue(yield* noticeForm.verify(receipt))
        for (const rejected of [
          { ...receipt, id: randomUUID() },
          { ...receipt, values: fields },
          { ...receipt, values: { ...values, publishNow: 'true' } },
          { ...receipt, startedAt: saved.updatedAt.add({ milliseconds: 1 }).toString() },
          { ...receipt, updatedAt: saved.updatedAt.add({ milliseconds: 1 }).toString() },
        ]) {
          assert.isFalse(yield* noticeForm.verify(rejected))
        }
        for (const patch of [
          { createdAt: saved.createdAt.subtract({ seconds: 1 }) },
          { createdAt: saved.createdAt, createdBy: randomUUID() },
          { createdBy: actorId, status: 'published' },
        ] as const) {
          yield* db.use((d) => d.update(notices).set(patch).where(eq(notices.id, id)))
          assert.isFalse(yield* noticeForm.verify(receipt))
        }
      }),
    )
    .pipe(
      Effect.provide(harness.dbLayer),
      Effect.provideService(CurrentActor, {
        id: actorId,
        name: '公告编辑',
        email: null,
        departmentId: null,
        isSuperAdmin: false,
        isDisabled: false,
        dataScope: 'SELF_ONLY',
        visibleDepartmentIds: [],
        roles: [],
      }),
    )
})
