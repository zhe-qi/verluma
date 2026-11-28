import { Context, Effect, Layer } from 'effect'

import { type AppError } from '#shared/errors'
import { CurrentRequestContext } from '#shared/request-context'
import { auditLogs } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'

export interface AuditLogInput {
  readonly action: string
  readonly resourceType: string
  readonly resourceId?: string | null
  readonly beforeSnapshot?: Record<string, unknown> | null
  readonly afterSnapshot?: Record<string, unknown> | null
}

export interface AuditServiceShape {
  /** 记录关键管理操作审计日志（自动从 `CurrentRequestContext` 提取操作人、部门、IP、UA 与 traceId） */
  readonly record: (entry: AuditLogInput) => Effect.Effect<void, AppError>
}

export class AuditService extends Context.Service<AuditService, AuditServiceShape>()(
  '@verluma/api/AuditService',
) {
  static readonly layerLive = Layer.effect(
    AuditService,
    Effect.gen(function* () {
      const db = yield* DbService

      const record = Effect.fnUntraced(function* (entry: AuditLogInput) {
        const reqCtx = yield* CurrentRequestContext
        yield* db.use((d) =>
          d.insert(auditLogs).values({
            actorId: reqCtx?.user?.id ?? null,
            actorName: reqCtx?.user?.name ?? 'system',
            departmentId: reqCtx?.user?.departmentId ?? null,
            action: entry.action,
            resourceType: entry.resourceType,
            resourceId: entry.resourceId ?? null,
            traceId: reqCtx?.traceId ?? 'system',
            ipAddress: reqCtx?.ipAddress ?? null,
            userAgent: reqCtx?.userAgent ?? null,
            beforeSnapshot: entry.beforeSnapshot ?? null,
            afterSnapshot: entry.afterSnapshot ?? null,
          }),
        )
      })

      return AuditService.of({ record })
    }),
  )

  static layerStub(sink?: AuditLogInput[]) {
    return Layer.succeed(
      AuditService,
      AuditService.of({
        record: (entry) =>
          Effect.sync(() => {
            sink?.push(entry)
          }),
      }),
    )
  }
}
