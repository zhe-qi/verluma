import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { beforeAll } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { DbService } from '#infra/db.layer'
import { createAiCapabilityRegistry, type AiCapabilityContribution } from '#shared/ai-capabilities'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { CreateNoticeInputSchema, MAX_PAGE } from '@verluma/contract'
import { notices } from '@verluma/db/schema'

import { agentQuery, noticeList } from './agent.ts'
import { createAiCapabilities, noticeForm } from './ai.ts'
import { createNoticeRepo } from './repo.ts'

it('只有明确创建并持久化公告草稿的请求可进入写卡确认', () => {
  const accept = createAiCapabilities().writeTools!.find(
    (tool) => tool.name === 'createNoticeDraft',
  )!.acceptIntent!
  for (const text of [
    '请创建并保存系统公告草稿',
    '请创建公告草稿，标题是系统暂时不可用，正文是今晚维护',
    '请把公告保存为草稿，标题：“维护”，正文：系统暂时不可用',
    '新建公告草稿《系统暂时不可用》',
    '请保存公告草稿，标题“系统暂时不可用”，正文“维护通知”',
    '读取页面选中项后创建并保存公告草稿',
    '请把公告保存为草稿',
    '请创建一条系统公告草稿，不要发布',
    '/tool createNoticeDraft {"title":"检查"}',
  ]) {
    assert.isTrue(accept(text), text)
  }
  for (const text of [
    '请拟一条系统公告',
    '只在聊天里写公告，不要保存',
    '帮我填到公告页，别提交',
    '创建公告草稿，标题是系统暂时不可用，先别创建',
    '创建公告草稿，正文是今晚维护，暂时不要保存',
    '创建公告草稿，标题为“通知”，只在聊天里给我',
    '创建公告草稿，正文：先别创建',
    '创建公告草稿，只是举例',
    '创建公告草稿，标题是维护先不操作',
    '创建《稍后》公告草稿',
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

const contributions: readonly AiCapabilityContribution[] = createFeatureAiCapabilities()
const registry = createAiCapabilityRegistry(contributions)

it('共享操作指引依赖两个已注册工具，撤权后目录和留存正文均不可用', () => {
  const name = 'notice-status'
  const skill = contributions
    .flatMap((part) => part.skills ?? [])
    .find((entry) => entry.name === name)!
  const read = registry.getReadTool('readBusinessSkill')!
  const output = { name, version: skill.version, body: skill.body }
  const allowed = new Set(['ai:use', 'notice:read'] as const)
  assert.deepEqual(skill.requiredTools, ['getNoticeStatus', 'queryNotices'])
  assert.deepEqual(read.parse({ name }).requiredReadPermissions, ['ai:use', 'notice:read'])
  assert.include(JSON.stringify(read.inputSchema(allowed)), name)
  assert.isTrue(registry.isCurrentSkill(output, allowed))
  const revoked = new Set(['ai:use', 'notice:write'] as const)
  assert.notInclude(JSON.stringify(read.inputSchema(revoked)), name)
  assert.isFalse(registry.isCurrentSkill(output, revoked))
  for (const missing of skill.requiredTools) {
    const reduced = createAiCapabilityRegistry([
      {
        skills: [skill],
        readTools: registry
          .listReadTools()
          .filter((tool) => tool.name !== missing && tool.name !== read.name),
      },
    ])
    assert.isUndefined(reduced.getReadTool(read.name))
    assert.isFalse(reduced.isCurrentSkill(output, allowed))
  }
})

it.effect(
  '公告状态分页按未删除的匹配记录计数，翻到空页仍保留总数，结果不含标题、正文和审批配置',
  () => {
    const tool = registry.getReadTool('queryNotices')!
    assert.isNull(tool.inputSchema(new Set(['notice:write'])))
    assert.deepEqual(tool.parse({}).requiredReadPermissions, ['notice:read'])
    for (const input of [
      { keyword: '保密' },
      { status: 'other' },
      { page: MAX_PAGE + 1 },
      { pageSize: 51 },
    ]) {
      assert.throws(() => tool.parse(input))
    }
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const actorId = randomUUID()
          const db = yield* DbService
          const create = createNoticeRepo(
            CreateNoticeInputSchema.parse({ title: '保密', content: '不出站' }),
            { targetRoleIds: [], targetDepartmentIds: [] },
            actorId,
          )
          const visible = [yield* create, yield* create]
          const other = yield* create
          const removed = yield* create
          yield* db.use((d) =>
            d.update(notices).set({ status: 'published' }).where(eq(notices.id, other.id)),
          )
          yield* db.use((d) =>
            d
              .update(notices)
              .set({ deletedAt: removed.createdAt })
              .where(eq(notices.id, removed.id)),
          )
          const ids = []
          for (const page of [1, 2, 3]) {
            const result = yield* noticeList.execute({ status: 'draft', page, pageSize: 1 })
            const row = visible.find(({ id }) => id === result.items[0]?.id)
            const expected = {
              items:
                page === 3
                  ? []
                  : [{ id: row!.id, status: 'draft', updatedAt: row!.updatedAt.toString() }],
              pagination: { page, pageSize: 1, total: 2, totalPages: 2 },
            }
            assert.deepEqual(result, expected)
            assert.deepEqual(tool.projectCardResult?.(result), expected)
            assert.deepEqual(tool.projectForModel(result, new Set()).value, expected)
            ids.push(...result.items.map(({ id }) => id))
          }
          assert.sameMembers(
            ids,
            visible.map(({ id }) => id),
          )
        }),
      )
      .pipe(Effect.provide(harness.dbLayer))
  },
)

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
        roles: [],
      }),
    )
})
