import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService, type DbServiceShape } from '#infra/db.layer'
import { lockApprovalBusinessActor, requiresApproval } from '#shared/approval-bindings'
import { invalidateNoticeSummaries } from '#shared/cache'
import { createOnce } from '#shared/creation-receipt'
import { appError } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import { SseHubService, type SseEventMessage } from '#shared/sse-hub'
import {
  buildOffsetPage,
  UuidSchema,
  type CreateNoticeInput,
  type ListNoticesInput,
  type Notice,
  type NoticeTargetScope,
  type UpdateNoticeInput,
} from '@verluma/contract'

import { normalizeNoticeTargetIds, toNotice, toNoticeSummary } from './logic.ts'
import { noticeVersion, originalDraft } from './queries.ts'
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

/** 提交后先清理未读缓存，避免收到推送的客户端立即回查到旧计数。 */
const schedulePublishBroadcast = Effect.fnUntraced(function* (db: DbServiceShape, notice: Notice) {
  yield* db.onAfterCommit(invalidateNoticeSummaries)
  const maybeHub = yield* Effect.serviceOption(SseHubService)
  if (Option.isNone(maybeHub)) {
    return
  }
  yield* db.onAfterCommit(
    maybeHub.value.publishNotice(
      {
        targetScope: notice.targetScope,
        targetDepartmentIds: notice.targetDepartmentIds,
        targetRoleIds: notice.targetRoleIds,
      },
      noticePublishedEvent(notice),
    ),
  )
})

export const listNotices = Effect.fn('notices.list')(function* (input: ListNoticesInput) {
  const { rows, total } = yield* listNoticesRepo(input)
  return {
    approvalRequired: yield* requiresApproval('notice.publish'),
    ...buildOffsetPage({
      items: rows.map(toNoticeSummary),
      total,
      page: input.page,
      pageSize: input.pageSize,
    }),
  }
})

export const getNoticeById = Effect.fn('notices.getById')(function* (id: string) {
  const row = yield* findNoticeByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '系统公告' })
  }
  return { ...toNotice(row), version: noticeVersion(row) }
})

const withNoticeWriter = Effect.fnUntraced(function* <A, E, R>(
  actorId: string,
  write: (actor: AuthenticatedUser) => Effect.Effect<A, E, R>,
) {
  const db = yield* DbService
  return yield* db.withTransaction(
    Effect.gen(function* () {
      const actor = yield* lockApprovalBusinessActor(actorId, 'notice:write')
      return yield* write(actor).pipe(
        // 审批执行器保留系统审计身份，直接操作使用锁后主体。
        Effect.updateService(CurrentRequestContext, (ctx) =>
          ctx?.user?.id === actor.id ? { ...ctx, user: actor } : ctx,
        ),
      )
    }),
  )
})

export const createNotice = Effect.fn('notices.create')(function* (input: CreateNoticeInput) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* withNoticeWriter(requestActor.id, (user) =>
    Effect.gen(function* () {
      if (input.publishNow && (yield* requiresApproval('notice.publish'))) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: '请保存草稿，再在公告管理中提交审批',
        })
      }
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

export const createNoticeOnce = Effect.fn('notices.createOnce')(function* (
  input: CreateNoticeInput,
  operationId: string,
  runId?: string,
) {
  if (input.publishNow) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '本次确认仅允许保存草稿' })
  }
  return yield* createOnce(
    'notice',
    operationId,
    runId,
    input,
    createNotice(input).pipe(
      Effect.map((draft) => ({ id: draft.id, version: noticeVersion(draft) })),
    ),
    Effect.fnUntraced(function* (id: string, actorId: string, version?: string) {
      const draft = yield* originalDraft(id, actorId, version)
      if (!draft) {
        return yield* appError('CONFLICT', { resource: '公告草稿' })
      }
      return draft
    }),
  )
})

export const updateNotice = Effect.fn('notices.update')(function* (input: UpdateNoticeInput) {
  const requestActor = yield* CurrentActor
  const audit = yield* AuditService

  return yield* withNoticeWriter(requestActor.id, (user) =>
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

      if (input.expectedVersion !== undefined && noticeVersion(before) !== input.expectedVersion) {
        return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '公告草稿' })
      }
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

export const publishNotice = Effect.fn('notices.publish')(function* (
  id: string,
  expectedVersion: string,
) {
  const requestActor = yield* CurrentActor
  return yield* publishNoticeForActor(id, requestActor.id, expectedVersion)
})

export const prepareNoticeApproval = Effect.fn('notices.prepareApproval')(function* ({
  businessId,
  actorId,
}: {
  businessId: string
  actorId: string
}) {
  if (!UuidSchema.validate(businessId)) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '公告发布审批需要公告 ID' })
  }
  yield* lockApprovalBusinessActor(actorId, 'notice:write')
  const notice = yield* findNoticeByIdRepo(businessId, true)
  if (!notice) {
    return yield* appError('NOT_FOUND', { resource: '系统公告' })
  }
  if (notice.status !== 'draft') {
    return yield* appError('STATE_TRANSITION_CONFLICT', {
      resource: '系统公告',
      from: notice.status,
      to: 'published',
    })
  }
  return { businessVersion: noticeVersion(notice), summary: notice.title, fields: {} }
})

export const executeNoticeApproval = Effect.fn('notices.executeApproval')(function* (input: {
  businessId: string
  businessVersion: string
  instanceId: string
  applicantId: string
}) {
  yield* publishNoticeForActor(
    input.businessId,
    input.applicantId,
    input.businessVersion,
    input.instanceId,
  )
})

const publishNoticeForActor = Effect.fnUntraced(function* (
  id: string,
  actorId: string,
  expectedVersion: string,
  approvalInstanceId?: string,
) {
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* withNoticeWriter(actorId, (user) =>
    Effect.gen(function* () {
      if (!approvalInstanceId && (yield* requiresApproval('notice.publish'))) {
        return yield* appError('UNPROCESSABLE_ENTITY', {
          reason: '请刷新公告列表后提交审批',
        })
      }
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
      if (noticeVersion(draft) !== expectedVersion) {
        return yield* approvalInstanceId
          ? appError('UNPROCESSABLE_ENTITY', { reason: '公告草稿已变更，请重新发起审批' })
          : appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '公告草稿' })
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
        afterSnapshot: approvalInstanceId ? { ...dto, approvalInstanceId } : dto,
      })
      yield* schedulePublishBroadcast(db, dto)
      return dto
    }),
  )
})

export const revokeNotice = Effect.fn('notices.revoke')(function* (id: string) {
  const requestActor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* withNoticeWriter(requestActor.id, (user) =>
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
      yield* db.onAfterCommit(invalidateNoticeSummaries)
      return dto
    }),
  )
})

export const removeNotice = Effect.fn('notices.remove')(function* (id: string) {
  const requestActor = yield* CurrentActor
  const audit = yield* AuditService

  return yield* withNoticeWriter(requestActor.id, (user) =>
    Effect.gen(function* () {
      const before = yield* findNoticeByIdRepo(id, true)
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
