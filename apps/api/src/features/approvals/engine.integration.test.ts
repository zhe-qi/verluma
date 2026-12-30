import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

import { and, eq, sql } from 'drizzle-orm'
import { Context, Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect'
import { Spy } from 'effect/testing'
import { describe, expect, it, vi } from 'vitest'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { HatchetService, type RegisteredEffectTask } from '#infra/hatchet.layer'
import { currentInstant } from '#shared/current-instant'
import { appError } from '#shared/errors'
import { ModuleRegistry } from '#shared/module-manifest'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
} from '#shared/request-context'
import type { ApprovalGraph } from '@verluma/contract'
import {
  approvalInstances,
  approvalNodes,
  approvalVotes,
  outboxEvents,
  roles,
  userRoles,
  users,
} from '@verluma/db/schema'

import { moduleRegistry } from '../../composition/modules.gen.ts'
import {
  type ApprovalBusinessAdapter,
  ApprovalBusinessAdapters,
  ApprovalOrganization,
  executeTask,
  runTask,
} from './ports.ts'
import { publish, saveDraft, setActive, start, vote, retry, withdraw, remind } from './service.ts'
import { createTasks } from './tasks.ts'

const url = process.env['VERLUMA_TEST_APPROVAL_DATABASE_URL']
const token = process.env['VERLUMA_TEST_APPROVAL_HATCHET_TOKEN']
const pos = { x: 0, y: 0 }
function graph(role: string, quorum: number): ApprovalGraph {
  return {
    version: 3,
    steps: [
      { id: 'start', title: '', position: pos, config: { kind: 'start' } },
      {
        id: 'review',
        title: '复核',
        position: pos,
        config: { kind: 'approval', role, assignment: { kind: 'role' }, quorum, timeoutMinutes: 1 },
      },
      { id: 'ok', title: '', position: pos, config: { kind: 'end', result: 'approved' } },
      { id: 'no', title: '', position: pos, config: { kind: 'end', result: 'rejected' } },
    ],
    transitions: [
      { source: 'start', target: 'review', outcome: 'next' },
      { source: 'review', target: 'ok', outcome: 'approve' },
      { source: 'review', target: 'no', outcome: 'reject' },
    ],
  }
}
async function eventually(fn: () => Promise<boolean>, label: string) {
  await expect.poll(fn, { message: label, timeout: 35_000, interval: 100 }).toBe(true)
}

describe.skipIf(!url || !token)('独立 PostgreSQL 与 Hatchet 审批执行器', () => {
  it('从持久等待重启，验证早到、重复、票数、权限撤销、办结竞争与幂等业务重试', async () => {
    const suffix = randomUUID()
    vi.stubEnv('HATCHET_CLIENT_NAMESPACE', 'approval_it_' + suffix.replaceAll('-', ''))
    const ids = Array.from({ length: 5 }, () => randomUUID())
    const [owner, a, b, c, outsider] = ids as [string, string, string, string, string]
    const role = randomUUID()
    const dbLayer = DbService.layerPostgres(url!)
    let failBusiness = false
    const execute = Spy.effect<ApprovalBusinessAdapter['execute']>(() =>
      Effect.suspend(() =>
        failBusiness ? appError('UNPROCESSABLE_ENTITY', { reason: '业务版本不符' }) : Effect.void,
      ),
    )
    const outcomes = (id: string) =>
      Spy.runs(execute)
        .filter(({ args: [input] }) => input.instanceId === id)
        .map(({ exit }) => exit?._tag)
    const businessLayer = Layer.succeed(ApprovalBusinessAdapters, {
      'engine.test': {
        fields: ['rowCount'],
        prepare: () =>
          Effect.succeed({ businessVersion: 'v1', summary: '验证审批', fields: { rowCount: 12 } }),
        execute,
      },
    })
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        dbLayer,
        AuditService.layerLive.pipe(Layer.provide(dbLayer)),
        AuthzService.layer,
        Layer.succeed(ModuleRegistry, moduleRegistry),
        HatchetService.layerLive({ token: token! }),
        businessLayer,
        Layer.effect(
          ApprovalOrganization,
          Effect.gen(function* () {
            const database = yield* DbService
            const org = moduleRegistry.approvalOrganization
            return {
              available: Boolean(org),
              leaders: (id: string) =>
                org
                  ? org.leaders(id).pipe(Effect.provideService(DbService, database))
                  : Effect.succeed([]),
            }
          }),
        ).pipe(Layer.provide(dbLayer)),
      ),
    )
    const db = Context.get(await runtime.context(), DbService)
    const hatchet = Context.get(await runtime.context(), HatchetService)
    const actor = (id: string): AuthenticatedUser => ({
      id,
      email: null,
      name: '审批夹具',
      departmentId: null,
      isSuperAdmin: id === owner || id === outsider,
      isDisabled: false,
      roles: [],
    })
    const as = <T, E, R>(id: string, effect: Effect.Effect<T, E, R | CurrentActor>) =>
      effect.pipe(Effect.provideService(CurrentActor, actor(id)))
    const state = (id: string) =>
      runtime
        .runPromise(
          db.use((d) => d.select().from(approvalInstances).where(eq(approvalInstances.id, id))),
        )
        .then((rows) => rows[0]!)
    const waits = new Map<string, string>()
    let expiryNode: string | undefined
    const signalled = new Set<string>()
    let holdNextWait: PromiseWithResolvers<void> | undefined
    let workerScope = Scope.makeUnsafe('sequential')
    const tasks = createTasks().map(
      (task) =>
        ({
          ...task,
          execute: (input, ctx) =>
            Effect.gen(function* () {
              // 领取后才缩短夹具期限，避免 Worker 重启和队列等待耗尽定时器窗口。
              if (expiryNode && task.name === runTask.name && input.nodeId === expiryNode) {
                const node = expiryNode
                expiryNode = undefined
                const deadlineAt = (yield* currentInstant).add({ seconds: 3 })
                yield* db.use((d) =>
                  d.update(approvalNodes).set({ deadlineAt }).where(eq(approvalNodes.id, node)),
                )
              }
              return yield* task.execute(input, {
                ...ctx,
                ...(ctx.pushSignal && {
                  pushSignal: async (key, scope, payload) => {
                    await ctx.pushSignal!(key, scope, payload)
                    signalled.add(scope)
                  },
                }),
                ...(ctx.waitForSignal && {
                  waitForSignal: async (args) => {
                    waits.set(args.scope, args.deadline)
                    await holdNextWait?.promise
                    return ctx.waitForSignal!(args)
                  },
                }),
              })
            }),
        }) satisfies RegisteredEffectTask<AuthzService | DbService | HatchetService>,
    )
    async function openWorker() {
      await runtime.runPromise(
        Scope.provide(
          hatchet.startWorker({
            workerName: 'approval-it-' + suffix,
            slots: 8,
            tasks,
            runtime,
            wideEventSink: { emit: () => Effect.void },
          }),
          workerScope,
        ),
      )
    }
    async function stopWorker() {
      await Effect.runPromise(Scope.close(workerScope, Exit.void))
      workerScope = Scope.makeUnsafe('sequential')
    }
    async function verifyOrganizationReview() {
      const departmentId = randomUUID()
      await runtime.runPromise(
        db.executeRows(
          sql`insert into departments(id,code,name) values(${departmentId},${departmentId},'审批测试部门')`,
        ),
      )
      await runtime.runPromise(
        db.executeRows(
          sql`insert into department_leaders(department_id,user_id) values(${departmentId},${a})`,
        ),
      )
      await runtime.runPromise(
        db.executeRows(
          sql`insert into user_departments(user_id,department_id) values(${owner},${departmentId})`,
        ),
      )
      const serialGraph = graph(role, 1)
      serialGraph.steps[1]!.config = {
        kind: 'approval',
        role: '',
        assignment: { kind: 'organizationLeader' },
        quorum: 1,
      }
      serialGraph.steps.push({
        id: 'next',
        title: '指定人员',
        position: pos,
        config: {
          kind: 'approval',
          role: '',
          assignment: { kind: 'people', ids: [b] },
          quorum: 1,
        },
      })
      serialGraph.transitions[1]!.target = 'next'
      serialGraph.transitions.push(
        { source: 'next', target: 'ok', outcome: 'approve' },
        { source: 'next', target: 'no', outcome: 'reject' },
      )
      const serialDef = await runtime.runPromise(
        as(
          owner,
          saveDraft({
            key: 'org.' + suffix,
            name: '负责人串行',
            expectedRevision: 0,
            businessType: 'engine.test',
            graph: serialGraph,
          }),
        ),
      )
      await runtime.runPromise(
        as(owner, publish({ id: serialDef.id, expectedRevision: serialDef.revision })),
      )
      await runtime.runPromise(
        as(
          owner,
          setActive({ id: serialDef.id, expectedRevision: serialDef.revision + 1, active: true }),
        ),
      )
      const serial = await runtime.runPromise(
        as(owner, start({ businessType: serialDef.businessType, businessId: suffix })),
      )
      const first = (await state(serial.id)).currentNodeId!
      await runtime.runPromise(
        db.executeRows(
          sql`update department_leaders set user_id=${c} where department_id=${departmentId}`,
        ),
      )
      await expect(
        runtime.runPromise(as(a, vote({ id: serial.id, nodeId: first, decision: 'approve' }))),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await expect(
        runtime.runPromise(as(c, vote({ id: serial.id, nodeId: first, decision: 'approve' }))),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await runtime.runPromise(
        db.executeRows(
          sql`update department_leaders set user_id=${a} where department_id=${departmentId}`,
        ),
      )
      await runtime.runPromise(as(a, vote({ id: serial.id, nodeId: first, decision: 'approve' })))
      await eventually(
        async () => (await state(serial.id)).currentNodeId !== first,
        '串行指派进入指定人员节点',
      )
      const next = (await state(serial.id)).currentNodeId!
      await runtime.runPromise(as(b, vote({ id: serial.id, nodeId: next, decision: 'approve' })))
      await eventually(
        async () => (await state(serial.id)).executionStatus === 'succeeded',
        '组织与指定人员串行完成',
      )
      expect((await state(serial.id)).status).toBe('approved')
    }
    try {
      await runtime.runPromise(
        db.use((d) =>
          d.insert(users).values(
            ids.map((id) => ({
              id,
              name: '审批测试',
              username: id,
              isSuperAdmin: id === owner || id === outsider,
            })),
          ),
        ),
      )
      await runtime.runPromise(
        db.use((d) =>
          d.insert(roles).values({
            id: role,
            name: '测试投票',
            code: role,
            permissions: ['approval:read', 'approval:vote'],
          }),
        ),
      )
      await runtime.runPromise(
        db.use((d) =>
          d.insert(userRoles).values([a, b, c].map((userId) => ({ userId, roleId: role }))),
        ),
      )
      const draft = await runtime.runPromise(
        as(
          owner,
          saveDraft({
            expectedRevision: 0,
            key: 'test.' + suffix,
            businessType: 'engine.test',
            name: '测试流程',
            graph: graph(role, 2),
          }),
        ),
      )
      await runtime.runPromise(
        as(owner, publish({ id: draft.id, expectedRevision: draft.revision })),
      )
      await runtime.runPromise(
        as(owner, setActive({ id: draft.id, expectedRevision: draft.revision + 1, active: true })),
      )
      const rollbackTrace = randomUUID()
      const rollbackBusiness = 'rollback-' + suffix
      const rolledBack = start({
        businessType: draft.businessType,
        businessId: rollbackBusiness,
      }).pipe(
        Effect.provideService(CurrentRequestContext, {
          traceId: rollbackTrace,
          authMode: 'public',
          sessionId: null,
          user: actor(owner),
          ipAddress: null,
          userAgent: null,
        }),
        Effect.provideService(
          AuditService,
          AuditService.of({
            record: () => appError('INTERNAL_SERVER_ERROR', undefined, { why: '测试审批事务回滚' }),
          }),
        ),
      )
      await expect(runtime.runPromise(as(owner, rolledBack))).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      })
      expect(
        await runtime.runPromise(
          db.use((d) =>
            d
              .select({ id: approvalInstances.id })
              .from(approvalInstances)
              .where(eq(approvalInstances.businessId, rollbackBusiness)),
          ),
        ),
      ).toHaveLength(0)
      expect(
        await runtime.runPromise(
          db.use((d) =>
            d
              .select({ id: outboxEvents.id })
              .from(outboxEvents)
              .where(eq(outboxEvents.traceId, rollbackTrace)),
          ),
        ),
      ).toHaveLength(0)
      await openWorker()
      const { id } = await runtime.runPromise(
        as(owner, start({ businessType: draft.businessType, businessId: suffix })),
      )
      const nodeId = (await state(id)).currentNodeId!
      await eventually(async () => waits.has(nodeId), '真实 Worker 跨入持久等待')
      const intents = await runtime.runPromise(
        db.use((d) => d.select().from(outboxEvents).where(eq(outboxEvents.subjectId, id))),
      )
      expect(intents.some((row) => row.taskName === runTask.name && row.deliveredAt !== null)).toBe(
        true,
      )
      await expect(
        runtime.runPromise(
          as(owner, start({ businessType: draft.businessType, businessId: suffix })),
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      const changed = await runtime.runPromise(
        as(
          owner,
          saveDraft({
            id: draft.id,
            expectedRevision: 3,
            key: draft.key,
            businessType: draft.businessType,
            name: draft.name,
            graph: graph(role, 3),
          }),
        ),
      )
      await runtime.runPromise(
        as(owner, publish({ id: draft.id, expectedRevision: changed.revision })),
      )
      expect((await state(id)).version).toBe(1)
      const cast = (user: string, decision: 'approve' | 'reject') =>
        runtime.runPromise(
          as(
            user,
            vote({ id, nodeId, decision, ...(decision === 'reject' && { reason: '退回理由' }) }),
          ),
        )
      await expect(cast(outsider, 'approve')).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await runtime.runPromise(
        db.use((d) => d.update(roles).set({ permissions: [] }).where(eq(roles.id, role))),
      )
      await expect(cast(a, 'approve')).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await runtime.runPromise(
        db.use((d) =>
          d
            .update(roles)
            .set({ permissions: ['approval:read', 'approval:vote'] })
            .where(eq(roles.id, role)),
        ),
      )
      const independentVoteGrant = randomUUID()
      await runtime.runPromise(
        db.use((d) =>
          d.insert(roles).values({
            id: independentVoteGrant,
            code: independentVoteGrant,
            name: '独立功能权限',
            permissions: ['approval:read', 'approval:vote'],
          }),
        ),
      )
      await runtime.runPromise(
        db.use((d) => d.insert(userRoles).values({ roleId: independentVoteGrant, userId: b })),
      )
      await runtime.runPromise(
        db.use((d) =>
          d.delete(userRoles).where(and(eq(userRoles.userId, b), eq(userRoles.roleId, role))),
        ),
      )
      await expect(cast(b, 'approve')).rejects.toMatchObject({ code: 'FORBIDDEN' })
      await runtime.runPromise(
        db.use((d) => d.insert(userRoles).values({ userId: b, roleId: role })),
      )
      expect(
        await runtime.runPromise(
          db.use((d) => d.select().from(approvalVotes).where(eq(approvalVotes.nodeId, nodeId))),
        ),
      ).toHaveLength(0)
      await runtime.runPromise(as(owner, remind({ id, nodeId })))
      await stopWorker()
      await cast(a, 'reject')
      const concurrent = await Promise.allSettled([
        cast(b, 'approve'),
        cast(b, 'approve'),
        cast(c, 'approve'),
      ])
      expect(concurrent.filter((r) => r.status === 'fulfilled')).toHaveLength(2)
      const persisted = await runtime.runPromise(
        db.use((d) => d.select().from(approvalVotes).where(eq(approvalVotes.nodeId, nodeId))),
      )
      expect(persisted).toHaveLength(3)
      expect((await state(id)).status).toBe('pending')
      expect(outcomes(id)).toEqual([])
      failBusiness = true
      await openWorker()
      await eventually(
        async () => (await state(id)).executionStatus === 'failed',
        '重启后读取已落库票数，独立记录业务失败',
      )
      expect((await state(id)).status).toBe('approved')
      await runtime.runPromise(hatchet.runNoWait(runTask, { instanceId: id, nodeId }))
      expect(outcomes(id)).toEqual(['Failure'])
      failBusiness = false
      await runtime.runPromise(as(owner, retry({ id })))
      await runtime.runPromise(hatchet.runNoWait(executeTask, { instanceId: id, priorFailures: 1 }))
      await eventually(
        async () => (await state(id)).executionStatus === 'succeeded',
        '业务单独重试成功',
      )
      expect(outcomes(id)).toEqual(['Failure', 'Success'])

      const again = await runtime.runPromise(
        as(owner, start({ businessType: draft.businessType, businessId: suffix })),
      )
      await runtime.runPromise(as(owner, withdraw(again)))
      // 在设置 waitFor 之前先完成驳回并由真实 signal 任务推送，验证带 scope 的 lookback。
      holdNextWait = Promise.withResolvers<void>()
      const early = await runtime.runPromise(
        as(
          owner,
          start({ businessType: draft.businessType, businessId: suffix, resubmissionOf: again.id }),
        ),
      )
      const earlyNode = (await state(early.id)).currentNodeId!
      await eventually(
        async () => waits.has(earlyNode),
        'Worker 已读 active，尚未向 Hatchet 登记等待',
      )
      await runtime.runPromise(
        as(
          a,
          vote({ id: early.id, nodeId: earlyNode, decision: 'reject', reason: '全员签无法达标' }),
        ),
      )
      await eventually(async () => signalled.has(earlyNode), '真实引擎先收到节点表决事件')
      holdNextWait.resolve()
      holdNextWait = undefined
      await eventually(
        async () => (await state(early.id)).status === 'rejected',
        '已提交的早到事件唤醒后建等待',
      )
      await stopWorker()
      expect(outcomes(id)).toEqual(['Failure', 'Success'])
      const renewed = await runtime.runPromise(
        as(owner, start({ businessType: draft.businessType, businessId: suffix })),
      )
      const row = await state(renewed.id)
      expect(row.version).toBe(2)
      const node = row.currentNodeId!
      expiryNode = node
      await openWorker()
      await eventually(async () => waits.has(node), 'Worker 已登记定时等待')
      const deadline = Temporal.Instant.from(waits.get(node)!)
      await delay(
        Math.max(
          0,
          deadline.epochMilliseconds -
            (await runtime.runPromise(currentInstant)).epochMilliseconds +
            5,
        ),
      )
      await expect(
        runtime.runPromise(as(a, vote({ id: row.id, nodeId: node, decision: 'approve' }))),
      ).rejects.toMatchObject({ code: 'CONFLICT' })
      await eventually(
        async () => (await state(row.id)).executionStatus === 'succeeded',
        '超时业务执行完成',
      )
      expect((await state(row.id)).status).toBe('expired')
      expect(
        await runtime.runPromise(
          db.use((d) => d.select().from(approvalVotes).where(eq(approvalVotes.nodeId, node))),
        ),
      ).toHaveLength(0)
      if (moduleRegistry.approvalOrganization) {
        await verifyOrganizationReview()
      }
    } finally {
      holdNextWait?.resolve()
      await stopWorker()
      await runtime.dispose()
      vi.unstubAllEnvs()
    }
  }, 150_000)
})
