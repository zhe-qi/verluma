import { Cause, Effect, Exit } from 'effect'
import { match } from 'ts-pattern'
import type { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import {
  HatchetService,
  isRetryableTaskFailure,
  type EffectTaskDescriptor,
} from '#infra/hatchet.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { lockApprovalBusinessActor } from '#shared/approval-bindings'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { loadActiveActionPrincipals } from '#shared/principal-loader'
import { CurrentActor } from '#shared/request-context'
import { createRowMapper } from '#shared/row-types'
import { tupleKey } from '#shared/tuple-key'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import {
  ApprovalDefinitionSchema,
  ApprovalVersionSchema,
  UuidSchema,
  ApprovalFieldsSchema,
  type ApprovalConfig,
  type ApprovalEventKind,
  type ApprovalGraph,
  type ApprovalInstanceStatus,
  type ApprovalVoteSchema,
  type SaveApprovalDraftSchema,
  type DeleteApprovalDraftSchema,
  type PublishApprovalSchema,
  type SetApprovalActiveSchema,
  type SimulateApprovalSchema,
  type StartApprovalSchema,
  type Permission,
} from '@verluma/contract'

import { graphIssue, tallyVotes, traverse } from './logic.ts'
import {
  ApprovalBusinessAdapters,
  ApprovalOrganization,
  ApprovalNotifications,
  runTask,
  signalTask,
  executeTask,
} from './ports.ts'
import { assertInstanceReadable, snapshotDeadline, snapshotExpired } from './queries.ts'
import { approvalRepo, type InstanceRow, type NodeRow, type VersionRow } from './repo.ts'

const invalid = (reason: string) => appError('UNPROCESSABLE_ENTITY', { reason })
const conflict = (message: string) => appError('CONFLICT', { resource: '审批状态' }, { message })
const toDefinition = createRowMapper(ApprovalDefinitionSchema, ['createdAt', 'updatedAt'])
const toVersion = createRowMapper(ApprovalVersionSchema, ['createdAt'])
const repository = Effect.map(DbService, approvalRepo)
const authorizedActor = Effect.fnUntraced(function* (permission: Permission) {
  const { id } = yield* CurrentActor
  return yield* lockApprovalBusinessActor(id, permission)
})
const inTransaction = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.flatMap(DbService, (db) => db.withTransaction(operation))
const businessAdapter = Effect.fnUntraced(function* (type: string) {
  const adapters = yield* ApprovalBusinessAdapters
  const adapter = Object.hasOwn(adapters, type) ? adapters[type] : undefined
  if (!adapter) {
    return yield* invalid('当前项目未接入该审批业务')
  }
  return adapter
})
const checkGraph = Effect.fnUntraced(function* (type: string, graph: ApprovalGraph) {
  const adapter = yield* businessAdapter(type)
  const organization = yield* ApprovalOrganization
  const issue = graphIssue(graph, adapter.fields, organization.available === true)
  if (issue) {
    return yield* invalid(issue)
  }
  return adapter
})

const MAX_DEFINITION_COUNTER = 2_147_483_647
const definitionForUpdate = Effect.fnUntraced(function* (
  repo: ReturnType<typeof approvalRepo>,
  id: string,
  expectedRevision: number,
) {
  const current = yield* repo.definition(id)
  // 先核对行锁下的修订号，避免把过期请求误报成当前流程耗尽。
  if (current.revision !== expectedRevision) {
    return yield* conflict('审批流程已由其他请求更新')
  }
  if (current.revision >= MAX_DEFINITION_COUNTER) {
    return yield* conflict('流程修订号已达上限，请新建流程')
  }
  return current
})

export const saveDraft = Effect.fn('approvals.saveDraft')(function* (
  input: z.infer<typeof SaveApprovalDraftSchema>,
) {
  const repo = yield* repository
  const actor = yield* authorizedActor('approval:design')
  const audit = yield* AuditService
  yield* businessAdapter(input.businessType)
  const now = yield* currentInstant
  const { id, key, name, businessType, graph, expectedRevision } = input
  if ((id === undefined) !== (expectedRevision === 0)) {
    return yield* invalid('新建草稿的期望修订号应为零，更新时需提供原修订号')
  }
  if (id) {
    const current = yield* definitionForUpdate(repo, id, expectedRevision)
    if (current.key !== key || current.businessType !== businessType) {
      return yield* invalid('流程键和业务类型在创建后不可修改')
    }
  }
  const row = id
    ? yield* repo.updateDefinition(id, expectedRevision, {
        name,
        graph,
        updatedAt: now,
        updatedBy: actor.id,
      })
    : yield* repo.createDefinition({
        key,
        name,
        businessType,
        graph,
        createdBy: actor.id,
        updatedBy: actor.id,
        createdAt: now,
        updatedAt: now,
      })
  yield* audit.record('approval_definition', {
    action: 'approval:save-draft',
    resourceId: row.id,
    afterSnapshot: { revision: row.revision, key },
  })
  return toDefinition({
    ...row,
    isActive: (yield* repo.activeDefinitionId(row.businessType)) === row.id,
  })
}, inTransaction)
export const deleteDraft = Effect.fn('approvals.deleteDraft')(function* (
  input: z.infer<typeof DeleteApprovalDraftSchema>,
) {
  yield* authorizedActor('approval:design')
  const repo = yield* repository
  const current = yield* repo.definition(input.id)
  if (current.publishedVersion !== null) {
    return yield* conflict('只能删除从未发布的流程草稿')
  }
  const deleted = yield* repo.deleteDraft(current.id, input.expectedRevision)
  yield* (yield* AuditService).record('approval_definition', {
    action: 'approval:delete-draft',
    resourceId: deleted.id,
    beforeSnapshot: {
      key: deleted.key,
      businessType: deleted.businessType,
      revision: deleted.revision,
    },
  })
  return { id: deleted.id, deleted: true as const }
}, inTransaction)

export const publish = Effect.fn('approvals.publish')(function* (
  input: z.infer<typeof PublishApprovalSchema>,
) {
  const actor = yield* authorizedActor('approval:design')
  const repo = yield* repository
  const current = yield* definitionForUpdate(repo, input.id, input.expectedRevision)
  yield* checkGraph(current.businessType, current.graph)
  const version = (current.publishedVersion ?? 0) + 1
  if (version > MAX_DEFINITION_COUNTER) {
    return yield* conflict('流程发布版本号已达上限，请新建流程')
  }
  const now = yield* currentInstant
  yield* repo.updateDefinition(input.id, input.expectedRevision, {
    publishedVersion: version,
    updatedAt: now,
    updatedBy: actor.id,
  })
  const row = yield* repo.createVersion({
    definitionId: current.id,
    version,
    graph: current.graph,
    createdAt: now,
  })
  yield* (yield* AuditService).record('approval_definition', {
    action: 'approval:publish',
    resourceId: current.id,
    afterSnapshot: { version },
  })
  return toVersion(row)
}, inTransaction)
export const setActive = Effect.fn('approvals.setActive')(function* (
  input: z.infer<typeof SetApprovalActiveSchema>,
) {
  const actor = yield* authorizedActor('approval:design')
  const repo = yield* repository
  const current = yield* definitionForUpdate(repo, input.id, input.expectedRevision)
  if (input.active) {
    if (current.publishedVersion === null) {
      return yield* invalid('请先发布流程版本')
    }
    const version = yield* repo.version(current.id, current.publishedVersion)
    yield* checkGraph(current.businessType, version.graph)
  }

  yield* repo.lockBusinessType(current.businessType, 'update')
  const before = yield* repo.activeDefinitionId(current.businessType)
  const now = yield* currentInstant
  const updated = yield* repo.updateDefinition(current.id, input.expectedRevision, {
    updatedAt: now,
    updatedBy: actor.id,
  })
  if (input.active) {
    yield* repo.bindDefinition(current.businessType, current.id)
  } else {
    yield* repo.unbindDefinition(current.businessType, current.id)
  }
  const after = yield* repo.activeDefinitionId(current.businessType)
  yield* (yield* AuditService).record('approval_definition', {
    action: 'approval:set-active',
    resourceId: current.id,
    beforeSnapshot: { activeDefinitionId: before ?? null },
    afterSnapshot: { activeDefinitionId: after ?? null },
  })
  return toDefinition({ ...updated, isActive: after === current.id })
}, inTransaction)

export const simulate = Effect.fn('approvals.simulate')(function* (
  input: z.infer<typeof SimulateApprovalSchema>,
) {
  const adapter = yield* checkGraph(input.businessType, input.graph)
  if (Object.keys(input.fields).some((name) => !adapter.fields.includes(name))) {
    return yield* invalid('模拟字段超出已注册业务范围')
  }
  const result = traverse(input.graph, input.fields, input.decisions)
  if (result.kind === 'invalid') {
    return yield* invalid(result.message)
  }
  return {
    path: result.path,
    result: result.kind === 'wait' ? ('waiting' as const) : result.result,
  }
})

const recipients = Effect.fnUntraced(function* (
  config: ApprovalConfig,
  applicantId: string,
  only?: string,
) {
  const repo = yield* repository
  const assignment = config.assignment
  if (assignment.kind === 'role') {
    return [...new Set((yield* repo.rolePeople(config.role, only)).map((row) => row.id))]
  }
  const ids =
    assignment.kind === 'people'
      ? assignment.ids
      : yield* (yield* ApprovalOrganization).leaders(applicantId)
  const selected = only ? ids.filter((id) => id === only) : [...new Set(ids)]
  return selected.length === 0 ? [] : (yield* repo.activePeople(selected)).map((row) => row.id)
})
const eligibleReviewers = Effect.fnUntraced(function* (ids: readonly string[]) {
  const authz = yield* AuthzService
  const eligible: string[] = []
  for (const principal of yield* loadActiveActionPrincipals(ids)) {
    const actions = yield* authz.evaluateAllowedActions(principal, GLOBAL_RESOURCE, [
      'approval:read',
      'approval:vote',
    ])
    if (actions.length === 2) {
      eligible.push(principal.id)
    }
  }
  return eligible
})
const event = Effect.fnUntraced(function* (
  instance: InstanceRow,
  kind: ApprovalEventKind,
  nodeId: string | null,
  actorId: string | null,
  ids: readonly string[],
) {
  const repo = yield* repository
  const now = yield* currentInstant
  const row = yield* repo.event({ instanceId: instance.id, kind, nodeId, actorId, createdAt: now })
  yield* (yield* ApprovalNotifications).record({
    eventId: row.id,
    kind,
    instanceId: instance.id,
    nodeId,
    recipients: [...new Set(ids)],
    summary: instance.summary,
  })
})
function intent<T extends { instanceId: string; nodeId?: string; outboxEventId?: string }>(
  task: EffectTaskDescriptor<T>,
  input: Omit<NoInfer<T>, 'outboxEventId'> & { instanceId: string; nodeId?: string },
) {
  return Effect.gen(function* () {
    yield* recordWorkflowIntents(yield* DbService, yield* HatchetService, task, [
      {
        subjectId: input.instanceId,
        // 终态重试必须产生新意图，即使上一轮派发已执行、ACK 仍在回写途中。
        dedupeKey: input.nodeId === undefined ? null : tupleKey(input.instanceId, input.nodeId),
        input,
      },
    ])
  })
}

const finish = Effect.fnUntraced(function* (
  instance: InstanceRow,
  status: Exclude<ApprovalInstanceStatus, 'pending'>,
  actorId: string | null,
  others: readonly string[] = [],
) {
  const repo = yield* repository
  const now = yield* currentInstant
  yield* repo.changeInstance(instance.id, 'pending', {
    status,
    executionStatus: 'pending',
    currentNodeId: null,
    updatedAt: now,
  })
  yield* event(instance, status, instance.currentNodeId, actorId, [instance.applicantId, ...others])
  yield* intent(executeTask, { instanceId: instance.id, priorFailures: 0 })
})

/** 每个节点拥有独立的持久等待。旧运行重放只接触原节点，新节点的等待意图与指派一同提交。 */
const advance = Effect.fnUntraced(function* (
  instance: InstanceRow,
  version: VersionRow,
  after?: { stepId: string; outcome: 'approve' | 'reject' },
) {
  const deadline = yield* snapshotDeadline(instance)
  if (snapshotExpired(deadline, yield* currentInstant)) {
    return yield* finish(instance, 'expired', null)
  }
  const result = traverse(version.graph, instance.fields, {}, after)
  const repo = yield* repository
  return yield* match(result)
    .with({ kind: 'invalid' }, ({ message }) => invalid(message))
    .with({ kind: 'end' }, ({ result: status }) => finish(instance, status, null))
    .with({ kind: 'wait' }, ({ step }) =>
      Effect.gen(function* () {
        const ids = yield* eligibleReviewers(yield* recipients(step.config, instance.applicantId))
        const canAssign = ids.length >= step.config.quorum
        if (!after && !canAssign) {
          return yield* invalid('节点可用审批人数不足')
        }
        const now = yield* currentInstant
        const nodeDeadline = now.add({ minutes: step.config.timeoutMinutes ?? 1440 })
        const row = yield* repo.createNode({
          instanceId: instance.id,
          stepId: step.id,
          title: step.title,
          quorum: step.config.quorum,
          status: canAssign ? 'active' : 'rejected',
          deadlineAt:
            deadline && Temporal.Instant.compare(deadline, nodeDeadline) < 0
              ? deadline
              : nodeDeadline,
          createdAt: now,
        })
        if (!canAssign) {
          yield* event(instance, 'assignmentFailed', row.id, null, [])
          return yield* finish({ ...instance, currentNodeId: row.id }, 'rejected', null)
        }
        yield* repo.assign(row.id, ids)
        yield* repo.changeInstance(instance.id, 'pending', {
          currentNodeId: row.id,
          updatedAt: now,
        })
        yield* event(instance, 'assigned', row.id, null, ids)
        yield* intent(runTask, { instanceId: instance.id, nodeId: row.id })
      }),
    )
    .exhaustive()
})
export const start = Effect.fn('approvals.start')(function* (
  input: z.infer<typeof StartApprovalSchema>,
) {
  const actor = yield* authorizedActor('approval:start')
  const repo = yield* repository
  // 先查绑定，再按启停流程相同的顺序锁定定义和业务类型，最后复核绑定。
  const definitionId = yield* repo.activeDefinitionId(input.businessType)
  if (!definitionId) {
    return yield* conflict('当前业务未启用审批，请刷新业务页面')
  }
  const def = yield* repo.definition(definitionId, 'share')
  if (!def.publishedVersion) {
    return yield* invalid('流程尚未发布')
  }
  // 切换到其他定义不会锁住当前定义，起单须持有业务类型共享锁直到业务快照落库。
  yield* repo.lockBusinessType(def.businessType, 'share')
  if (
    def.businessType !== input.businessType ||
    (yield* repo.activeDefinitionId(def.businessType)) !== def.id
  ) {
    return yield* conflict('审批流程已变化，请刷新业务页面')
  }
  const version = yield* repo.version(def.id, def.publishedVersion)
  const adapter = yield* checkGraph(def.businessType, version.graph)
  let businessId = input.businessId
  if (adapter.businessIdFormat === 'uuid') {
    const parsed = UuidSchema.safeParse(businessId)
    if (!parsed.success) {
      return yield* invalid('业务对象需要有效的 UUID')
    }
    businessId = parsed.data
  }
  if (input.resubmissionOf) {
    const source = yield* repo.resubmission(input.resubmissionOf)
    if (
      source.applicantId !== actor.id ||
      source.businessType !== def.businessType ||
      (adapter.businessIdFormat === 'uuid'
        ? source.businessId.toLowerCase()
        : source.businessId) !== businessId ||
      source.status !== 'withdrawn'
    ) {
      return yield* invalid('仅可重新发起本人撤回的同业务审批')
    }
  }
  if (yield* repo.hasPendingBusiness(def.businessType, businessId, adapter.businessIdFormat)) {
    return yield* conflict('该业务已有进行中的审批')
  }
  const snapshot = yield* adapter.prepare({ actorId: actor.id, businessId })
  const fields = ApprovalFieldsSchema.safeParse(snapshot.fields)
  if (
    !fields.success ||
    Object.keys(fields.data).some((field) => !adapter.fields.includes(field)) ||
    version.graph.steps.some(
      ({ config }) =>
        config.kind === 'condition' && !Object.hasOwn(fields.data, config.field ?? 'amount'),
    ) ||
    !snapshot.businessVersion ||
    snapshot.businessVersion.length > 500 ||
    !snapshot.summary ||
    snapshot.summary.length > 2000
  ) {
    return yield* invalid('业务适配器返回的版本、审批摘要或条件快照无效')
  }
  const now = yield* currentInstant
  const instance = yield* repo.insertInstance({
    definitionId: def.id,
    definitionName: def.name,
    versionId: version.id,
    version: version.version,
    businessType: def.businessType,
    businessId,
    businessVersion: snapshot.businessVersion,
    summary: snapshot.summary,
    fields: fields.data,
    applicantId: actor.id,
    resubmissionOf: input.resubmissionOf ?? null,
    createdAt: now,
    updatedAt: now,
    createdBy: actor.id,
    updatedBy: actor.id,
  })
  if (adapter.bind) {
    yield* adapter.bind({
      resubmissionOf: input.resubmissionOf ?? null,
      instanceId: instance.id,
      businessId,
      businessVersion: snapshot.businessVersion,
      applicantId: actor.id,
    })
  }
  yield* event(instance, 'started', null, actor.id, [actor.id])
  yield* advance(instance, version)
  yield* (yield* AuditService).record('approval_instance', {
    action: 'approval:start',
    resourceId: instance.id,
    afterSnapshot: { definitionId: def.id, version: version.version },
  })
  return { id: instance.id }
}, inTransaction)

function activeNode(instance: InstanceRow, nodeId: string) {
  if (instance.status !== 'pending' || instance.currentNodeId !== nodeId) {
    return conflict('审批已结束或节点已经推进')
  }
  return Effect.flatMap(repository, (repo) => repo.node(instance.id, nodeId))
}
const beforeDeadline = Effect.fnUntraced(function* (instance: InstanceRow, node: NodeRow) {
  // 对升级前已创建且尚未按业务期限截断的节点，也按实际快照复核。
  const deadline = yield* snapshotDeadline(instance)
  const now = yield* currentInstant
  if (snapshotExpired(deadline, now)) {
    return yield* conflict('业务快照已失效，请重新申请')
  }
  if (node.status !== 'active' || Temporal.Instant.compare(now, node.deadlineAt) >= 0) {
    return yield* conflict('当前节点已经表决或超过截止时间')
  }
  return now
})
export const vote = Effect.fn('approvals.vote')(function* (
  input: z.infer<typeof ApprovalVoteSchema>,
) {
  const repo = yield* repository
  const instance = yield* repo.instance(input.id)
  const actor = yield* authorizedActor('approval:vote')
  yield* (yield* AuthzService).authorize({
    principal: toAuthzPrincipalSlice(actor),
    action: 'approval:read',
    resource: GLOBAL_RESOURCE,
  })
  const node = yield* activeNode(instance, input.nodeId)
  if (!(yield* repo.assigned(node.id, actor.id))) {
    return yield* appError('FORBIDDEN', { action: 'approval:vote' })
  }
  const version = yield* repo.version(instance.definitionId, instance.version)
  const config = version.graph.steps.find((step) => step.id === node.stepId)?.config
  if (
    config?.kind !== 'approval' ||
    !(yield* recipients(config, instance.applicantId, actor.id)).includes(actor.id)
  ) {
    return yield* appError('FORBIDDEN', { action: 'approval:vote' })
  }
  const now = yield* beforeDeadline(instance, node)
  if (input.decision === 'reject' && !input.reason?.trim()) {
    return yield* invalid('驳回必须填写理由')
  }
  yield* repo.vote({
    nodeId: node.id,
    userId: actor.id,
    decision: input.decision,
    reason: input.reason ?? null,
    createdAt: now,
  })
  const { approved, remaining } = yield* repo.voteCounts(node.id)
  const closed = tallyVotes(node.quorum, approved, remaining)
  const affected =
    closed === 'active' ? [] : (yield* repo.awaitingVotes(node.id)).map((row) => row.id)
  yield* event(instance, 'voted', node.id, actor.id, [actor.id, instance.applicantId, ...affected])
  if (closed !== 'active') {
    yield* repo.changeNode(node.id, closed)
    yield* intent(signalTask, { instanceId: instance.id, nodeId: node.id })
  }
  yield* (yield* AuditService).record('approval_instance', {
    action: 'approval:vote',
    resourceId: instance.id,
    afterSnapshot: { nodeId: node.id, decision: input.decision },
  })
  return { id: instance.id }
}, inTransaction)

export const withdraw = Effect.fn('approvals.withdraw')(function* (input: { id: string }) {
  const repo = yield* repository
  const instance = yield* repo.instance(input.id)
  const actor = yield* authorizedActor('approval:read')
  if (instance.applicantId !== actor.id) {
    return yield* appError('FORBIDDEN', { action: 'approval:read' })
  }
  if (!instance.currentNodeId) {
    return yield* conflict('当前申请无法撤回')
  }
  const node = yield* activeNode(instance, instance.currentNodeId)
  yield* beforeDeadline(instance, node)
  yield* repo.changeNode(node.id, 'withdrawn')
  const awaiting = yield* repo.awaitingVotes(node.id)
  yield* finish(
    instance,
    'withdrawn',
    actor.id,
    awaiting.map((user) => user.id),
  )
  yield* intent(signalTask, { instanceId: instance.id, nodeId: node.id })
  yield* (yield* AuditService).record('approval_instance', {
    action: 'approval:withdraw',
    resourceId: instance.id,
  })
  return { id: instance.id }
}, inTransaction)

export const remind = Effect.fn('approvals.remind')(function* (input: {
  id: string
  nodeId: string
}) {
  const repo = yield* repository
  const instance = yield* repo.instance(input.id)
  const actor = yield* authorizedActor('approval:read')
  if (instance.applicantId !== actor.id) {
    return yield* appError('FORBIDDEN', { action: 'approval:read' })
  }
  const node = yield* activeNode(instance, input.nodeId)
  const now = yield* beforeDeadline(instance, node)
  if (
    node.lastRemindedAt &&
    now.epochMilliseconds - node.lastRemindedAt.epochMilliseconds < 60_000
  ) {
    return yield* conflict('该节点一分钟内已经催办')
  }
  yield* repo.markReminded(node.id, now)
  const awaiting = yield* repo.awaitingVotes(node.id)
  const version = yield* repo.version(instance.definitionId, instance.version)
  const config = version.graph.steps.find((step) => step.id === node.stepId)?.config
  if (config?.kind !== 'approval') {
    return yield* conflict('已发布版本中找不到当前审批节点')
  }
  const eligible = new Set(yield* recipients(config, instance.applicantId))
  const reminderIds = yield* eligibleReviewers(
    awaiting.map(({ id }) => id).filter((id) => eligible.has(id)),
  )
  yield* event(instance, 'reminded', node.id, actor.id, reminderIds)
  yield* (yield* AuditService).record('approval_instance', {
    action: 'approval:remind',
    resourceId: instance.id,
  })
  return { id: instance.id }
}, inTransaction)
export const retry = Effect.fn('approvals.retry')(function* (input: { id: string }) {
  const repo = yield* repository
  const instance = yield* repo.instance(input.id)
  const actor = yield* authorizedActor('approval:retry')
  if (!actor.isSuperAdmin && instance.applicantId !== actor.id) {
    return yield* appError('FORBIDDEN', { action: 'approval:retry' })
  }
  yield* assertInstanceReadable(actor, instance)
  if (instance.status === 'pending' || instance.executionStatus !== 'failed') {
    return yield* conflict('只能重试终态审批的失败执行')
  }
  yield* repo.changeInstance(
    instance.id,
    instance.status,
    { executionStatus: 'pending', executionError: null, updatedAt: yield* currentInstant },
    'failed',
  )
  yield* intent(executeTask, {
    instanceId: instance.id,
    priorFailures: yield* repo.executionFailureCount(instance.id),
  })
  yield* (yield* AuditService).record('approval_instance', {
    action: 'approval:retry',
    resourceId: instance.id,
  })
  return { id: instance.id }
}, inTransaction)

export const inspectWaitingNode = Effect.fn('approvals.advance')(function* (
  instanceId: string,
  nodeId: string,
) {
  const repo = yield* repository
  const instance = yield* repo.instance(instanceId)
  if (
    instance.status !== 'pending' ||
    !instance.currentNodeId ||
    instance.currentNodeId !== nodeId
  ) {
    return null
  }
  const node = yield* repo.node(instanceId, instance.currentNodeId)
  if (node.status === 'active') {
    const deadline = yield* snapshotDeadline(instance)
    const now = yield* currentInstant
    if (!snapshotExpired(deadline, now) && Temporal.Instant.compare(now, node.deadlineAt) < 0) {
      return {
        nodeId: node.id,
        since: node.createdAt.toString(),
        deadline: (deadline && Temporal.Instant.compare(deadline, node.deadlineAt) < 0
          ? deadline
          : node.deadlineAt
        ).toString(),
      }
    }
    yield* repo.changeNode(node.id, 'expired')
    const awaiting = yield* repo.awaitingVotes(node.id)
    yield* finish(
      instance,
      'expired',
      null,
      awaiting.map((row) => row.id),
    )
    return null
  }
  if (node.status === 'approved' || node.status === 'rejected') {
    const version = yield* repo.version(instance.definitionId, instance.version)
    yield* advance(instance, version, {
      stepId: node.stepId,
      outcome: node.status === 'approved' ? 'approve' : 'reject',
    })
  }
  return null
}, inTransaction)

export const executeResult = Effect.fn('approvals.execute')(function* (
  instanceId: string,
  lastAttempt: boolean,
  priorFailures: number,
) {
  const repo = yield* repository
  const instance = yield* repo.instance(instanceId)
  if (instance.status === 'pending' || instance.executionStatus !== 'pending') {
    return
  }
  // 人工重试会再次进入 pending。持锁核对失败事件数，隔离旧轮次补投。
  if (priorFailures !== (yield* repo.executionFailureCount(instanceId))) {
    return
  }
  const result = instance.status
  const db = yield* DbService
  // 内层保存点确保业务写入失败时完整回滚，外层实例锁与失败记录仍可原子提交。
  const exit = yield* Effect.exit(
    db.withTransaction(
      Effect.gen(function* () {
        const adapter = yield* businessAdapter(instance.businessType)
        yield* adapter.execute({
          instanceId,
          businessId: instance.businessId,
          businessVersion: instance.businessVersion,
          applicantId: instance.applicantId,
          result,
        })
      }),
    ),
  )
  const now = yield* currentInstant
  if (Exit.isFailure(exit)) {
    if (
      Cause.hasInterruptsOnly(exit.cause) ||
      (!lastAttempt && isRetryableTaskFailure(Cause.squash(exit.cause)))
    ) {
      return yield* Effect.failCause(exit.cause)
    }
    yield* Effect.logError('审批业务执行失败', Cause.pretty(exit.cause))
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* repo.changeInstance(
          instanceId,
          result,
          {
            executionStatus: 'failed',
            executionError: '业务执行失败，请核对业务版本与运行日志',
            updatedAt: now,
          },
          'pending',
        )
        yield* event(instance, 'executionFailed', null, null, [instance.applicantId])
      }),
    )
    return
  }
  yield* repo.changeInstance(
    instanceId,
    result,
    { executionStatus: 'succeeded', executionError: null, updatedAt: now },
    'pending',
  )
  yield* event(instance, 'executionSucceeded', null, null, [instance.applicantId])
}, inTransaction)
