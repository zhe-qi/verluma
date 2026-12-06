import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import {
  buildOffsetPage,
  type CreateNoticeInput,
  type ListNoticesInput,
  type Notice,
  type NoticeTargetScope,
  type UpdateNoticeInput,
} from '@verluma/contract'

import { normalizeNoticeTargetIds, toNotice } from './logic.ts'
import {
  createNoticeRepo,
  findActiveDepartmentsByIdsRepo,
  findActiveRolesByIdsRepo,
  findNoticeByIdRepo,
  listNoticesRepo,
  publishNoticeAtomicRepo,
  revokeNoticeAtomicRepo,
  softDeleteNoticeAtomicRepo,
  updateNoticeDraftRepo,
  type NormalizedNoticeTargets,
} from './repo.ts'

/** 把受众归一化决策映射为最终 ID 列表，`empty_*` 决策统一转 422。 */
const resolveTargets = Effect.fnUntraced(function* (
  targetScope: NoticeTargetScope,
  rawDepartmentIds: readonly string[] | undefined,
  rawRoleIds: readonly string[] | undefined,
) {
  return yield* match(normalizeNoticeTargetIds(targetScope, rawDepartmentIds, rawRoleIds))
    .with({ kind: 'ok' }, ({ targetDepartmentIds, targetRoleIds }) =>
      Effect.succeed({ targetDepartmentIds, targetRoleIds }),
    )
    .with({ kind: 'empty_departments' }, () =>
      appError('UNPROCESSABLE_ENTITY', { reason: '按部门定向发布时至少需要选择一个目标部门' }),
    )
    .with({ kind: 'empty_roles' }, () =>
      appError('UNPROCESSABLE_ENTITY', { reason: '按角色定向发布时至少需要选择一个目标角色' }),
    )
    .exhaustive()
})

const assertDepartmentsExist = Effect.fnUntraced(function* (ids: readonly string[]) {
  const found = yield* findActiveDepartmentsByIdsRepo(ids)
  if (found.length !== ids.length) {
    return yield* appError('NOT_FOUND', { resource: '目标部门' })
  }
})

const assertRolesExist = Effect.fnUntraced(function* (ids: readonly string[]) {
  const found = yield* findActiveRolesByIdsRepo(ids)
  if (found.length !== ids.length) {
    return yield* appError('NOT_FOUND', { resource: '目标角色' })
  }
})

/** 校验定向受众引用的部门/角色均有效，避免写入悬空 ID。 */
const assertTargetsExist = Effect.fnUntraced(function* (
  targetScope: NoticeTargetScope,
  targets: NormalizedNoticeTargets,
) {
  yield* match(targetScope)
    .with('all', () => Effect.void)
    .with('departments', () => assertDepartmentsExist(targets.targetDepartmentIds))
    .with('roles', () => assertRolesExist(targets.targetRoleIds))
    .exhaustive()
})

const noticePublishedEvent = (notice: Notice): SseEventMessage => ({
  event: 'notice.published',
  data: {
    noticeId: notice.id,
    title: notice.title,
    noticeType: notice.noticeType,
    isPinned: notice.isPinned,
    publishedAt: notice.publishedAt,
  },
})

/**
 * 事务提交后推送公告发布事件（SSE 为可选设施，未装配时静默跳过）：
 * - `all` 直接全员广播；
 * - `departments` / `roles` 由每个实例在本机在线用户中查询受众并投递。
 */
const schedulePublishBroadcast = Effect.fnUntraced(function* (db: DbServiceShape, notice: Notice) {
  const maybeHub = yield* Effect.serviceOption(SseHubService)
  if (Option.isNone(maybeHub)) {
    return
  }
  const hub = maybeHub.value
  const message = noticePublishedEvent(notice)

  yield* match(notice.targetScope)
    .with('all', () => db.onAfterCommit(hub.publishAll(message)))
    .with('departments', 'roles', (scope) =>
      db.onAfterCommit(
        hub.publishNotice(
          {
            targetScope: scope,
            targetDepartmentIds: notice.targetDepartmentIds,
            targetRoleIds: notice.targetRoleIds,
          },
          message,
        ),
      ),
    )
    .exhaustive()
})

export const listNotices = Effect.fn('notices.list')(function* (input: ListNoticesInput) {
  const { rows, total } = yield* listNoticesRepo(input)
  return buildOffsetPage({
    items: rows.map(toNotice),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getNoticeById = Effect.fn('notices.getById')(function* (id: string) {
  const row = yield* findNoticeByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '系统公告' })
  }
  return toNotice(row)
})

export const createNotice = Effect.fn('notices.create')(function* (input: CreateNoticeInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const targets = yield* resolveTargets(
        input.targetScope,
        input.targetDepartmentIds,
        input.targetRoleIds,
      )
      yield* assertTargetsExist(input.targetScope, targets)
      const created = yield* createNoticeRepo(input, targets, user.id)
      const dto = toNotice(created)
      yield* audit.record('notice', {
        action: 'notice:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      if (input.publishNow) {
        yield* schedulePublishBroadcast(db, dto)
      }
      return dto
    }),
  )
})

export const updateNotice = Effect.fn('notices.update')(function* (input: UpdateNoticeInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findNoticeByIdRepo(input.id, true)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '系统公告' })
      }
      yield* match(before.status)
        .with('draft', () => Effect.void)
        .with('published', () =>
          appError('STATE_TRANSITION_CONFLICT', {
            resource: '系统公告',
            from: 'published',
            to: 'draft',
          }),
        )
        .with('revoked', () =>
          appError('STATE_TRANSITION_CONFLICT', {
            resource: '系统公告',
            from: 'revoked',
            to: 'draft',
          }),
        )
        .exhaustive()

      let targets: NormalizedNoticeTargets | undefined
      if (
        input.targetScope !== undefined ||
        input.targetDepartmentIds !== undefined ||
        input.targetRoleIds !== undefined
      ) {
        const nextScope = input.targetScope ?? before.targetScope
        targets = yield* resolveTargets(
          nextScope,
          input.targetDepartmentIds ?? before.targetDepartmentIds,
          input.targetRoleIds ?? before.targetRoleIds,
        )
        yield* assertTargetsExist(nextScope, targets)
      }

      const updated = yield* updateNoticeDraftRepo(input, targets, user.id)
      const dto = toNotice({
        ...updated,
        publisherName: before.publisherName,
        readCount: before.readCount,
      })
      yield* audit.record('notice', {
        action: 'notice:update',
        resourceId: dto.id,
        beforeSnapshot: toNotice(before),
        afterSnapshot: dto,
      })
      return dto
    }),
  )
})

export const publishNotice = Effect.fn('notices.publish')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const draft = yield* findNoticeByIdRepo(id, true)
      if (!draft) {
        return yield* appError('NOT_FOUND', { resource: '系统公告' })
      }
      if (draft.status !== 'draft') {
        return yield* appError('STATE_TRANSITION_CONFLICT', {
          resource: '系统公告',
          from: draft.status,
          to: 'published',
        })
      }
      const targets = yield* resolveTargets(
        draft.targetScope,
        draft.targetDepartmentIds,
        draft.targetRoleIds,
      )
      yield* assertTargetsExist(draft.targetScope, targets)
      const result = yield* publishNoticeAtomicRepo(id, user.id)
      const dto = yield* match(result)
        .with({ status: 'published' }, ({ row }) => Effect.succeed(toNotice(row)))
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统公告' }))
        .with({ status: 'conflict' }, ({ currentStatus }) =>
          appError('STATE_TRANSITION_CONFLICT', {
            resource: '系统公告',
            from: currentStatus,
            to: 'published',
          }),
        )
        .exhaustive()
      yield* audit.record('notice', {
        action: 'notice:publish',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      yield* schedulePublishBroadcast(db, dto)
      return dto
    }),
  )
})

export const revokeNotice = Effect.fn('notices.revoke')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const result = yield* revokeNoticeAtomicRepo(id, user.id)
      const dto = yield* match(result)
        .with({ status: 'revoked' }, ({ row }) => Effect.succeed(toNotice(row)))
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统公告' }))
        .with({ status: 'conflict' }, ({ currentStatus }) =>
          appError('STATE_TRANSITION_CONFLICT', {
            resource: '系统公告',
            from: currentStatus,
            to: 'revoked',
          }),
        )
        .exhaustive()
      yield* audit.record('notice', {
        action: 'notice:revoke',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      return dto
    }),
  )
})

export const removeNotice = Effect.fn('notices.remove')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findNoticeByIdRepo(id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '系统公告' })
      }
      const result = yield* softDeleteNoticeAtomicRepo(id, user.id)
      yield* match(result)
        .with({ status: 'deleted' }, () => Effect.void)
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统公告' }))
        .with({ status: 'published' }, () =>
          appError('STATE_TRANSITION_CONFLICT', {
            resource: '系统公告',
            from: 'published',
            to: 'deleted',
          }),
        )
        .exhaustive()
      yield* audit.record('notice', {
        action: 'notice:delete',
        resourceId: id,
        beforeSnapshot: toNotice(before),
      })
      return { id, deleted: true as const }
    }),
  )
})
