import { randomUUID } from 'node:crypto'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { beforeAll } from 'vitest'

import { DbService } from '#infra/db.layer'
import { createAiCapabilityRegistry } from '#shared/ai-capabilities'
import { CurrentActor } from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/index'
import { params } from '@verluma/db/schema'

import { createAiCapabilities, paramForm } from './ai.ts'
import { updateParam } from './service.ts'

it('参数模型投影只保留明确公开的值，仍受字段脱敏策略约束', () => {
  const tool = createAiCapabilityRegistry([createAiCapabilities()]).getReadTool('queryParams')!
  const items: { key: string; value: string; isPublic?: boolean }[] = [
    { key: 'private', isPublic: false, value: 'secret' },
    { key: 'unknown', value: 'secret' },
    { key: 'public', isPublic: true, value: 'visible' },
  ]
  const expected = [
    { key: 'private', value: '[REDACTED_PRIVATE_PARAM]' },
    { key: 'unknown', value: '[REDACTED_PRIVATE_PARAM]' },
    { key: 'public', value: 'visible' },
  ]
  assert.deepEqual(tool.projectForModel({ items }, new Set()).value, { items: expected })
  for (const [index, item] of items.entries()) {
    assert.deepEqual(tool.projectForModel(item, new Set()).value, expected[index])
    assert.deepEqual(tool.projectForModel(item, new Set(['value'])).value, { key: item.key })
  }
})

let harness: PgliteTestHarness
beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return () => harness.close()
})

it.effect('参数预填排除私有原值与只读键，核验本人实际提交的值及修订', () => {
  const actorId = randomUUID()
  return harness
    .runInRollbackTx(() =>
      Effect.gen(function* () {
        const db = yield* DbService
        const key = 'sys.upload_max_mb'
        const [original] = yield* db.use((d) =>
          d
            .insert(params)
            .values({
              key,
              name: '上传上限',
              value: '17',
              valueType: 'number',
              isPublic: false,
            })
            .returning(),
        )
        const id = original!.id
        const startedAt = original!.updatedAt.toString()
        const fields = yield* paramForm.prepare({ key, value: '21' })
        assert.deepEqual(fields, { key, id, updatedAt: startedAt, value: '21' })
        assert.isFalse(
          paramForm.schema.safeParse({ key: 'sys.login_max_failures', value: '3' }).success,
        )
        assert.isFalse(paramForm.schema.safeParse({ key, value: '3', isPublic: true }).success)
        assert.propertyVal(
          yield* Effect.flip(paramForm.prepare({ key, value: '0' })),
          'code',
          'INVALID_PARAM_VALUE',
        )
        const values = { value: '23' }
        const { updatedAt } = yield* updateParam({ id, expectedUpdatedAt: startedAt, ...values })
        const receipt = { fields, id, updatedAt, values, startedAt }
        assert.isTrue(yield* paramForm.verify(receipt))
        for (const rejected of [
          { ...receipt, id: randomUUID() },
          { ...receipt, fields: { ...fields, key: 'sys.site_name' } },
          { ...receipt, fields: { ...fields, updatedAt } },
          { ...receipt, values: { value: '21' } },
          { ...receipt, values: { ...values, isPublic: 'true' } },
          { ...receipt, updatedAt: startedAt },
        ]) {
          assert.isFalse(yield* paramForm.verify(rejected))
        }
        for (const patch of [
          { updatedBy: randomUUID() },
          { updatedBy: actorId, isReadonly: true },
        ]) {
          yield* db.use((d) => d.update(params).set(patch).where(eq(params.id, id)))
          assert.isFalse(yield* paramForm.verify(receipt))
        }
        assert.propertyVal(
          yield* Effect.flip(paramForm.prepare({ key, value: '21' })),
          'code',
          'IMMUTABLE_RESOURCE',
        )
      }),
    )
    .pipe(
      Effect.provide(harness.dbLayer),
      Effect.provide(auditLayerStub()),
      Effect.provideService(CurrentActor, {
        id: actorId,
        name: '参数编辑',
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
