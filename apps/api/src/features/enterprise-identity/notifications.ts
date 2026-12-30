import { createHash } from 'node:crypto'

import { Effect, Exit } from 'effect'
import { z } from 'zod'

import { DbService } from '#infra/db.layer'
import type { CredentialKeyring } from '#infra/enterprise-identity/credentials'
import { claimWorkflowIntents, finishWorkflowIntent } from '#infra/outbox.repo'
import { CurrentTenant, tenantScopedKey } from '#shared/tenant'
import { EnterpriseApplicationSchema } from '@verluma/contract'

import { insertEvent } from './repo.ts'
import { reconcileEnterprise, type DirectoryReader } from './service.ts'

const input = z.strictObject({
  platform: EnterpriseApplicationSchema.shape.platform,
  trigger: z.enum(['callback', 'stream']),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
})

// 由连接器租约持有者直接消费，独立于 Hatchet 注册任务。任务名只由服务端配置生成。
const taskName = (tenantId: string, connectorId: string) =>
  tenantScopedKey(tenantId, 'enterprise-events', connectorId)

export const enqueueEnterpriseEvent = Effect.fn('enterprise.enqueueEvent')(function* (
  connectorId: string,
  platform: z.infer<typeof input>['platform'],
  trigger: 'callback' | 'stream',
  eventId: string,
) {
  const { tenantId } = yield* CurrentTenant
  const hash = createHash('sha256').update(eventId).digest('hex')
  yield* insertEvent(taskName(tenantId, connectorId), connectorId, { platform, trigger, hash })
})

// 领取后再反查，反查期间到达的新事件留给下一轮。提交成功、回写前退出时由同步记录判重。
export const drainEnterpriseEvents = Effect.fn('enterprise.drainEvents')(function* (
  connectorId: string,
  keyring: CredentialKeyring,
  read?: DirectoryReader,
) {
  const db = yield* DbService
  const { tenantId } = yield* CurrentTenant
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const rows = yield* claimWorkflowIntents(db, [taskName(tenantId, connectorId)])
      const pending = []
      for (const row of rows) {
        const event = input.safeParse(row.input).data
        if (!event) {
          yield* finishWorkflowIntent(db, row, '企业事件载荷无效')
          yield* Effect.logWarning('企业事件载荷无效', { connectorId })
          continue
        }
        pending.push({ row, event })
      }
      const groups = Map.groupBy(pending, ({ event }) => event.platform + '/' + event.trigger)
      for (const group of groups.values()) {
        const { platform, trigger } = group[0]!.event
        const eventHashes = group.map(({ event }) => event.hash)
        const result = yield* restore(
          reconcileEnterprise(connectorId, keyring, { platform, trigger, eventHashes }, read),
        ).pipe(Effect.exit)
        // 超出扩权阈值时撤权和暂停决定已提交，等待管理员确认，无须反复重试。
        const done =
          Exit.isSuccess(result) &&
          (result.value.state === 'applied' ||
            result.value.state === 'duplicate' ||
            (result.value.state === 'blocked' &&
              'summary' in result.value &&
              !('reason' in result.value)))
        const error = done ? null : '企业事件核对未完成，等待重试'
        if (error) {
          yield* Effect.logWarning(error, { connectorId, attempts: group[0]!.row.attempts })
        }
        yield* db.withTransaction(
          Effect.forEach(group, ({ row }) => finishWorkflowIntent(db, row, error), {
            discard: true,
          }),
        )
      }
      return rows.length
    }),
  )
})
