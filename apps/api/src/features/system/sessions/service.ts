import { Effect, Option } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { assertCanManageTargetUser, assertDataScopeAccess } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { resolveDataScope } from '#shared/scope-plan'
import { SseHubService } from '#shared/sse-hub'
import { buildOffsetPage, type ListSessionsInput } from '@verluma/contract'

import { toOnlineSession } from './logic.ts'
import {
  deleteSessionByIdRepo,
  findSessionWithUserByIdRepo,
  insertSessionRevokedLoginLogRepo,
  listActiveSessionsRepo,
} from './repo.ts'

export const listOnlineSessions = Effect.fn('sessions.list')(function* (input: ListSessionsInput) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const { rows, total } = yield* listActiveSessionsRepo(input, resolveDataScope(actor))

  return buildOffsetPage({
    items: rows.map((entry) => toOnlineSession(entry, reqCtx?.sessionId === entry.session.id)),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const revokeOnlineSession = Effect.fn('sessions.revoke')(function* (id: string) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const audit = yield* AuditService
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findSessionWithUserByIdRepo(id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '在线会话' })
      }
      yield* assertCanManageTargetUser(
        actor,
        {
          id: existing.session.userId,
          isSuperAdmin: existing.isSuperAdmin,
          departmentId: existing.departmentId,
          roles: existing.targetRoles,
        },
        'session:revoke',
      )
      yield* assertDataScopeAccess(actor, {
        resourceLabel: '在线会话',
        departmentId: existing.departmentId,
        ownerId: existing.session.userId,
      })

      const deleted = yield* deleteSessionByIdRepo(id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '在线会话' })
      }
      yield* audit.record({
        action: 'session:revoke',
        resourceType: 'session',
        resourceId: existing.session.id,
        beforeSnapshot: {
          userId: existing.session.userId,
          userName: existing.userName,
          ipAddress: existing.session.ipAddress,
          userAgent: existing.session.userAgent,
        },
      })
      yield* insertSessionRevokedLoginLogRepo({
        userId: existing.session.userId,
        username: existing.username ?? existing.session.userId,
        userName: existing.userName,
        departmentId: existing.departmentId,
        ipAddress: existing.session.ipAddress,
        userAgent: existing.session.userAgent,
        traceId: reqCtx?.traceId ?? 'system',
      })
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectSession(existing.session.id))
      }

      return { id: existing.session.id, revoked: true as const }
    }),
  )
})
