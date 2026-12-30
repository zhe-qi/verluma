import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import { assert, it } from '@effect/vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Effect, Layer } from 'effect'
import { beforeAll, beforeEach, expect } from 'vitest'

import { LogArchiveService } from '#infra/log-archive.layer'
import { StorageService } from '#infra/storage.layer'
import { AiCapabilityRegistry } from '#shared/ai/capabilities'
import { currentInstant } from '#shared/current-instant'
import { ModuleRegistry } from '#shared/module-manifest'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { storageLayerStub } from '#testing/stubs/index'
import {
  aiConversations,
  aiRuns,
  aiToolExecutionAuditLogs,
  aiToolExecutions,
  auditLogs,
  params,
  users,
} from '@verluma/db/schema'

import { createFeatureAiCapabilities } from '../../composition/ai-capabilities.gen.ts'
import { moduleRegistry } from '../../composition/modules.gen.ts'
import { cleanupExpiredLogs } from '../audit-logs/service.ts'
import { AI_CONVERSATION_RETENTION_DAYS_KEY } from '../params/logic.ts'
import { cleanupExpiredAiConversations } from './service.ts'

const decompress = promisify(gunzip)
let harness: PgliteTestHarness

beforeAll(async () => {
  harness = await createPgliteTestHarness()
  return harness.close
})
beforeEach(() => harness.truncateAllTables())

it.effect('保留期非法时暂停任务清理，缺失时按 180 天保留证据，不按页面回执期限删除', () =>
  Effect.gen(function* () {
    const db = drizzle({ client: harness.pg })
    const actorId = randomUUID()
    const kept = randomUUID()
    const now = yield* currentInstant
    const cutoff = now.subtract({ hours: 180 * 24 })
    yield* Effect.promise(async () => {
      await db.insert(params).values({
        key: AI_CONVERSATION_RETENTION_DAYS_KEY,
        name: 'AI 会话保留天数',
        value: '6',
        valueType: 'number',
      })
      await db.insert(users).values({ id: actorId, name: '试点', username: 'ai-run-test' })
      const input = {
        actorId,
        tabId: randomUUID(),
        viewVersion: 1,
        callId: randomUUID(),
        traceId: 'trace-ai-run',
        state: {},
        expiresAt: cutoff.add({ minutes: 15 }),
      }
      await db.insert(aiRuns).values([
        { ...input, createdAt: cutoff.subtract({ seconds: 1 }) },
        { ...input, id: kept, createdAt: cutoff },
      ])
    })
    assert.deepEqual(yield* cleanupExpiredAiConversations(), {
      retentionDays: null,
      deletedCount: 0,
    })
    yield* Effect.promise(() =>
      db.delete(params).where(eq(params.key, AI_CONVERSATION_RETENTION_DAYS_KEY)),
    )
    assert.deepEqual(yield* cleanupExpiredAiConversations(), {
      retentionDays: 180,
      deletedCount: 1,
    })
    assert.strictEqual((yield* cleanupExpiredAiConversations()).deletedCount, 0)
    assert.deepEqual(yield* Effect.promise(() => db.select({ id: aiRuns.id }).from(aiRuns)), [
      { id: kept },
    ])
  }).pipe(
    Effect.provide(
      Layer.mergeAll(harness.dbLayer, AiCapabilityRegistry.layer(createFeatureAiCapabilities())),
    ),
  ),
)

it.effect.each([false, true])(
  '会话先清理 %s 时保留归档执行单 ID，并保护未到期会话',
  (cleanupAiFirst) =>
    Effect.gen(function* () {
      const audit = {
        id: randomUUID(),
        actorName: '测试管理员',
        action: 'role:update',
        resourceType: 'role',
        traceId: 'trace-audit',
        createdAt: (yield* currentInstant).subtract({ hours: 91 * 24 }),
      }
      const activeAuditId = randomUUID()
      const ownerId = randomUUID()
      const activeConversationId = randomUUID()
      const pendingConversationId = randomUUID()
      const expiredConversationId = randomUUID()
      const activeExecutionId = randomUUID()
      const archivedExecutionIds = [randomUUID(), randomUUID()].sort()
      const now = yield* currentInstant
      const aiCutoff = now.subtract({ hours: 180 * 24 })
      const db = drizzle({ client: harness.pg })
      yield* Effect.promise(async () => {
        await db.insert(params).values({
          key: AI_CONVERSATION_RETENTION_DAYS_KEY,
          name: 'AI 会话保留天数',
          value: '180',
          valueType: 'string',
        })
        await db
          .insert(users)
          .values({ id: ownerId, name: 'AI 测试用户', username: 'ai-test-user' })
        await db
          .insert(auditLogs)
          .values([audit, { ...audit, id: activeAuditId }, { ...audit, id: randomUUID() }])
        const conversation = {
          userId: ownerId,
          title: '测试',
          modelId: 'test',
          egressPolicyId: 'test',
        }
        await db.insert(aiConversations).values([
          {
            ...conversation,
            id: pendingConversationId,
            createdAt: aiCutoff.subtract({ seconds: 2 }),
            lastMessageAt: aiCutoff.subtract({ seconds: 2 }),
          },
          {
            ...conversation,
            id: activeConversationId,
            createdAt: aiCutoff.subtract({ seconds: 2 }),
            lastMessageAt: aiCutoff,
          },
          {
            ...conversation,
            id: expiredConversationId,
            createdAt: aiCutoff.subtract({ seconds: 1 }),
            lastMessageAt: aiCutoff.subtract({ seconds: 1 }),
          },
        ])
        const execution = {
          actorId: ownerId,
          toolName: '测试工具',
          riskTier: 'write',
          requiredPermission: 'role:write',
          argsJson: {},
          approvalStatus: 'approved',
          executionStatus: 'succeeded',
          traceId: 'trace-ai',
        } as const
        await db.insert(aiToolExecutions).values([
          {
            ...execution,
            conversationId: pendingConversationId,
            toolCallId: 'pending',
            approvalStatus: 'pending',
            executionStatus: 'pending',
            expiresAt: now.add({ minutes: 5 }),
          },
          {
            ...execution,
            id: activeExecutionId,
            conversationId: activeConversationId,
            toolCallId: 'active',
          },
          ...archivedExecutionIds.map((id) => ({
            ...execution,
            id,
            conversationId: expiredConversationId,
            toolCallId: id,
          })),
        ])
        await db
          .insert(aiToolExecutionAuditLogs)
          .values([
            { executionId: activeExecutionId, auditLogId: activeAuditId },
            ...archivedExecutionIds.map((executionId) => ({ executionId, auditLogId: audit.id })),
          ])
      })

      // 类型错误时不采用数字外观的值，仍可清理未关联 AI 的审计。
      assert.strictEqual((yield* cleanupExpiredLogs()).auditDeletedCount, 1)
      assert.strictEqual((yield* cleanupExpiredAiConversations()).deletedCount, 0)
      yield* Effect.promise(() =>
        db
          .update(params)
          .set({ valueType: 'number' })
          .where(eq(params.key, AI_CONVERSATION_RETENTION_DAYS_KEY)),
      )
      if (cleanupAiFirst) {
        const result = yield* cleanupExpiredAiConversations()
        assert.strictEqual(result.deletedCount, 1)
      }
      const result = yield* cleanupExpiredLogs()
      assert.strictEqual(result.auditDeletedCount, 1)
      const [location] = result.archivedLocations
      assert.isDefined(location)
      const storage = yield* StorageService
      const bytes = yield* storage.getObject(location)
      assert.isNotNull(bytes)
      const data = yield* Effect.promise(() => decompress(bytes))
      const archive = data
        .toString('utf8')
        .trimEnd()
        .split('\n')
        .map((line): unknown => JSON.parse(line))
      assert.lengthOf(archive, 1)
      assert.deepInclude(archive[0], { eventId: audit.id, aiExecutionIds: archivedExecutionIds })
      assert.strictEqual(
        (yield* cleanupExpiredLogs().pipe(Effect.provide(LogArchiveService.layerDisabled)))
          .auditDeletedCount,
        0,
      )
      assert.deepEqual(
        yield* Effect.promise(() => db.select({ id: auditLogs.id }).from(auditLogs)),
        [{ id: activeAuditId }],
      )
      assert.deepEqual(
        yield* Effect.promise(() =>
          db
            .select({
              executionId: aiToolExecutionAuditLogs.executionId,
              auditLogId: aiToolExecutionAuditLogs.auditLogId,
            })
            .from(aiToolExecutionAuditLogs),
        ),
        [{ executionId: activeExecutionId, auditLogId: activeAuditId }],
      )
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harness.dbLayer,
          AiCapabilityRegistry.layer(createFeatureAiCapabilities()),
          Layer.succeed(ModuleRegistry, moduleRegistry),
          LogArchiveService.layerS3.pipe(Layer.provideMerge(storageLayerStub())),
        ),
      ),
    ),
)

it('执行单只关联同会话消息，单删消息保留执行单，整会话删除仍级联', async () => {
  const pg = harness.pg
  await pg.exec(`
 insert into "user"(name,username) values ('测试','fixture');
 insert into ai_conversations(user_id,title,model_id,egress_policy_id) select id,t,'m','p' from "user" cross join (values ('a'),('b')) tmp(t);
 insert into ai_messages(conversation_id,sequence,role,parts,trace_id) select id,1,'assistant','[]','t' from ai_conversations;
 insert into ai_tool_executions(conversation_id,message_id,tool_call_id,actor_id,tool_name,risk_tier,required_permission,args_json,approval_status,execution_status,trace_id)
 select c.id,m.id,'call',c.user_id,'test','read','p','{}','not_required','succeeded','t' from ai_conversations c join ai_messages m on c.id=m.conversation_id;
 `)
  await expect(
    pg.exec(
      'update ai_tool_executions t set message_id=m.id from ai_messages m where m.conversation_id<>t.conversation_id',
    ),
  ).rejects.toMatchObject({ code: '23503' })
  await pg.exec(
    "delete from ai_messages where conversation_id=(select id from ai_conversations where title='a');delete from ai_conversations where title='b'",
  )
  expect((await pg.query('select message_id from ai_tool_executions')).rows).toEqual([
    { message_id: null },
  ])
})
