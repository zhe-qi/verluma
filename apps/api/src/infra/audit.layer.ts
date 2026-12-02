import { Context, Effect, Layer } from 'effect'
import type { IsUnion } from 'type-fest'

import { type AppError } from '#shared/errors'
import { CurrentRequestContext } from '#shared/request-context'
import type { AuditEvent, AuditResource } from '@verluma/db'
import { auditLogs } from '@verluma/db/schema'

import { DbService } from './db.layer.ts'

type AuditDetails<Resource extends AuditResource> = {
  readonly action: AuditEvent<Resource>['action']
  readonly resourceId?: string | null
  readonly beforeSnapshot?: Record<string, unknown> | null
  readonly afterSnapshot?: Record<string, unknown> | null
}

export type AuditLogInput = AuditDetails<AuditResource> & { readonly resourceType: AuditResource }

export interface AuditServiceShape {
  /** 从首参推导可选动作；动态资源先收窄，以免将其他资源的动作写入日志。 */
  readonly record: <Resource extends AuditResource>(
    resourceType: Resource,
    details: IsUnion<Resource> extends true ? never : AuditDetails<NoInfer<Resource>>,
  ) => Effect.Effect<void, AppError>
}

export class AuditService extends Context.Service<AuditService, AuditServiceShape>()(
  '@verluma/api/AuditService',
) {
  static readonly layerLive = Layer.effect(
    AuditService,
    Effect.gen(function* () {
      const db = yield* DbService

      const record = Effect.fnUntraced(function* <Resource extends AuditResource>(
        resourceType: Resource,
        entry: AuditDetails<Resource>,
      ) {
        const reqCtx = yield* CurrentRequestContext
        yield* db.use((d) =>
          d.insert(auditLogs).values({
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
        record: (resourceType, entry) =>
          Effect.sync(() => {
            sink?.push({ ...entry, resourceType })
          }),
      }),
    )
  }
}
