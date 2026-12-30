import { Context, Effect, Layer, Option } from 'effect'
import type { IsUnion } from 'type-fest'

import { type AppError } from '#shared/errors'
import { CurrentRequestContext, type AuthenticatedUser } from '#shared/request-context'
import { requireReturningRow } from '#shared/sql-filters'
import type { AuditEvent, AuditResource } from '@verluma/db'
import { auditLogs } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'
import { LogDrainService } from './log-drain.layer.ts'
import { toAuditSecurityLogEvent } from './security-log-event.ts'

type AuditDetails<Resource extends AuditResource> = {
  readonly action: AuditEvent<Resource>['action']
  readonly resourceId?: string | null
  readonly beforeSnapshot?: Record<string, unknown> | null
  readonly afterSnapshot?: Record<string, unknown> | null
}

export type AuditLogInput = AuditDetails<AuditResource> & { readonly resourceType: AuditResource }

/** 等待行锁期间操作者可能已调岗。审计沿用请求元数据，归属和姓名采用锁内复核的主体。 */
export function withAuditActor(actor: AuthenticatedUser) {
  // 独立审批使用发起人权限执行，但审计归属实际确认人。
  return Effect.updateService(CurrentRequestContext, (ctx) =>
    ctx?.user?.id === actor.id ? { ...ctx, user: actor } : ctx,
  )
}

/** 每个工具执行作用域持有独立收集器，调用方在同一事务内持久化关联。 */
export const CurrentAuditLogCollector = Context.Reference<string[] | undefined>(
  '@verluma/api/CurrentAuditLogCollector',
  { defaultValue: () => undefined },
)

/** 仅在同一写入批次内收集外发事件。所有审计行仍在原事务内逐条落库。 */
function createAuditDrainBatch() {
  const rows: (typeof auditLogs.$inferSelect)[] = []
  let flush: Effect.Effect<void> | undefined
  return {
    append(service: LogDrainService['Service'], row: typeof auditLogs.$inferSelect) {
      rows.push(row)
      flush ??= Effect.suspend(() =>
        service.emitBatch(rows.map((item) => toAuditSecurityLogEvent(item, service.source))),
      )
    },
    get flush() {
      return flush
    },
  }
}

export interface AuditServiceShape {
  /** 从首参推导可选动作；动态资源先收窄，以免将其他资源的动作写入日志。 */
  readonly record: <Resource extends AuditResource>(
    resourceType: Resource,
    details: IsUnion<Resource> extends true ? never : AuditDetails<NoInfer<Resource>>,
    batch?: ReturnType<typeof createAuditDrainBatch>,
  ) => Effect.Effect<string, AppError>
}

export class AuditService extends Context.Service<AuditService, AuditServiceShape>()(
  '@verluma/api/AuditService',
) {
  static readonly layerLive = Layer.effect(
    AuditService,
    Effect.gen(function* () {
      const db = yield* DbService
      const maybeLogDrain = yield* Effect.serviceOption(LogDrainService)

      const record = Effect.fnUntraced(function* <Resource extends AuditResource>(
        resourceType: Resource,
        entry: AuditDetails<Resource>,
        batch?: ReturnType<typeof createAuditDrainBatch>,
      ) {
        const reqCtx = yield* CurrentRequestContext
        const collector = yield* CurrentAuditLogCollector
        const rows = yield* db.use((d) =>
          d
            .insert(auditLogs)
            .values({
              actorId: reqCtx?.user?.id ?? null,
              actorName: reqCtx?.user?.name ?? 'system',
              departmentId: reqCtx?.user?.departmentId ?? null,
              action: entry.action,
              resourceType,
              resourceId: entry.resourceId ?? null,
              traceId: reqCtx?.traceId ?? 'system',
              ipAddress: reqCtx?.ipAddress ?? null,
              userAgent: reqCtx?.userAgent ?? null,
              beforeSnapshot: entry.beforeSnapshot ?? null,
              afterSnapshot: entry.afterSnapshot ?? null,
            })
            .returning(),
        )
        const inserted = yield* requireReturningRow(rows, '写入业务审计日志')
        const { id } = inserted
        collector?.push(id)
        if (Option.isSome(maybeLogDrain) && maybeLogDrain.value.enabled) {
          const logDrain = maybeLogDrain.value
          if (batch) {
            batch.append(logDrain, inserted)
          } else {
            yield* db.onAfterCommit(
              Effect.suspend(() =>
                logDrain.emit(toAuditSecurityLogEvent(inserted, logDrain.source)),
              ),
            )
          }
        }
        return id
      })

      return AuditService.of({ record })
    }),
  )
}
// module:enterprise-identity
export { createAuditDrainBatch }
// endmodule
