import { randomUUID } from 'node:crypto'

import { assert, beforeAll } from '@effect/vitest'
import { Effect, Layer } from 'effect'

import { moduleManifest } from '#features/approvals/module'
import { detail } from '#features/approvals/queries'
import {
  inspectWaitingNode,
  publish,
  saveDraft,
  setActive,
  vote,
} from '#features/approvals/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { EnvService, parseEnv } from '#infra/env'
import { IdempotencyService } from '#infra/idempotency.layer'
import { InboxService } from '#infra/inbox.layer'
import { SessionStoreService } from '#infra/session-store'
import { WebhookService } from '#infra/webhook.layer'
import { ModuleRegistry } from '#shared/module-manifest'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { hatchetLayerStub, redisLayerStub, storageLayerStub } from '#testing/stubs/index'
import { type ApprovalGraph } from '@verluma/contract'
import {
  departmentLeaders,
  departments,
  users,
  roles,
  userDepartments,
  userRoles,
} from '@verluma/db/schema'

import { moduleRegistry } from '../composition/modules.gen.ts'

const env = parseEnv({
  NODE_ENV: 'test',
  APP_PUBLIC_URL: 'http://localhost:3000',
  ADMIN_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'test-database',
  REDIS_URL: 'test-redis',
  BETTER_AUTH_SECRET: 'test-only-secret-for-approvals-123456',
  BETTER_AUTH_URL: 'http://localhost:3000',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'test',
  S3_ACCESS_KEY_ID: 'test',
  S3_SECRET_ACCESS_KEY: 'test',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
})

export const owner = randomUUID()
export const reviewer = randomUUID()
export const department = randomUUID()
export const reviewerRole = randomUUID()

export const asUser = <A, E, R>(userId: string, operation: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const actor = yield* loadPrincipalFromDb(userId)
    assert.isNotNull(actor)
    return yield* operation.pipe(
      Effect.provideService(CurrentActor, actor!),
      Effect.provideService(CurrentRequestContext, {
        user: actor,
        traceId: 'approval-business-test',
        authMode: 'cookie',
        sessionId: null,
        ipAddress: null,
        userAgent: null,
      }),
    )
  })

export function graph(conditional = false): ApprovalGraph {
  const position = { x: 0, y: 0 }
  const first = {
    id: 'first',
    title: '初审',
    position,
    config: { kind: 'approval', role: '', assignment: { kind: 'organizationLeader' }, quorum: 1 },
  } as const
  const steps: ApprovalGraph['steps'] = [
    { id: 'start', title: '', position, config: { kind: 'start' } },
    first,
    { id: 'yes', title: '', position, config: { kind: 'end', result: 'approved' } },
    { id: 'no', title: '', position, config: { kind: 'end', result: 'rejected' } },
  ]
  const transitions: ApprovalGraph['transitions'] = [
    { source: 'start', target: 'first', outcome: 'next' },
    { source: 'first', target: conditional ? 'size' : 'yes', outcome: 'approve' },
    { source: 'first', target: 'no', outcome: 'reject' },
  ]
  if (conditional) {
    steps.push(
      {
        id: 'size',
        title: '',
        position,
        config: { kind: 'condition', field: 'rowCount', threshold: 2 },
      },
      {
        ...first,
        id: 'second',
        title: '复核',
        config: { ...first.config, role: reviewerRole.toUpperCase(), assignment: { kind: 'role' } },
      },
    )
    transitions.push(
      { source: 'size', target: 'second', outcome: 'atLeast' },
      { source: 'size', target: 'yes', outcome: 'below' },
      { source: 'second', target: 'yes', outcome: 'approve' },
      { source: 'second', target: 'no', outcome: 'reject' },
    )
  }
  return { version: 3, steps, transitions }
}

export const createDefinition = Effect.fnUntraced(function* (
  businessType: string,
  conditional = false,
  active = true,
) {
  const draft = yield* asUser(
    owner,
    saveDraft({
      key: `test.${randomUUID()}`,
      name: '测试流程',
      businessType,
      expectedRevision: 0,
      graph: graph(conditional),
    }),
  )
  yield* asUser(owner, publish({ id: draft.id, expectedRevision: draft.revision }))
  if (active) {
    yield* asUser(owner, setActive({ id: draft.id, expectedRevision: draft.revision + 1, active }))
  }
  return draft.id
})

export const approveStep = Effect.fnUntraced(function* (id: string, stepId: string) {
  const before = yield* asUser(reviewer, detail({ id }))
  const node = before.nodes.find((entry) => entry.id === before.currentNodeId)
  assert.strictEqual(node?.stepId, stepId)
  assert.isTrue(before.canVote)
  yield* asUser(reviewer, vote({ id, nodeId: node!.id, decision: 'approve' }))
  yield* inspectWaitingNode(id, node!.id)
})

export function useApprovalFixture() {
  let harness: PgliteTestHarness

  beforeAll(() =>
    Effect.gen(function* () {
      harness = yield* Effect.acquireRelease(
        Effect.promise(() =>
          createPgliteTestHarness({ rollbackIsolationLevel: 'repeatable read' }),
        ),
        (db) => Effect.promise(() => db.close()),
      )
      yield* Effect.gen(function* () {
        const db = yield* DbService
        yield* db.use((d) =>
          d.insert(users).values([
            { id: owner, name: '审批申请人', username: 'approval-owner', isSuperAdmin: true },
            { id: reviewer, name: '审批复核人', username: 'approval-reviewer' },
          ]),
        )
        yield* db.use((d) =>
          d.insert(departments).values({
            id: department,
            code: 'approval-review',
            name: '审批部门',
          }),
        )
        yield* db.use((d) =>
          d.insert(departmentLeaders).values({ userId: reviewer, departmentId: department }),
        )
        yield* db.use((d) =>
          d.insert(userDepartments).values({ userId: owner, departmentId: department }),
        )
        yield* db.use((d) =>
          d.insert(roles).values({
            id: reviewerRole,
            name: '审批复核',
            code: 'approval-review',
            permissions: ['approval:read', 'approval:vote'],
          }),
        )
        yield* db.use((d) => d.insert(userRoles).values({ userId: reviewer, roleId: reviewerRole }))
      }).pipe(Effect.provide(harness.dbLayer))
    }),
  )

  function testLayer() {
    const sse = SseHubService.layer({ subscribeBroadcast: false })
    const redis = redisLayerStub()
    const hatchet = hatchetLayerStub()
    const core = Layer.mergeAll(
      harness.dbLayer,
      sse,
      AuthzService.layer,
      storageLayerStub(),
      hatchet,
      redis,
      IdempotencyService.layer.pipe(Layer.provide(harness.dbLayer)),
      SessionStoreService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      WebhookService.layer({ adapters: [] }).pipe(Layer.provide([harness.dbLayer, hatchet])),
      Layer.succeed(ModuleRegistry, moduleRegistry),
      Layer.succeed(EnvService, env),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      InboxService.layerLive.pipe(Layer.provide([harness.dbLayer, sse])),
    )
    return moduleManifest.contributes.layers[0]!().pipe(Layer.provideMerge(core))
  }

  return {
    get harness() {
      return harness
    },
    testLayer,
  }
}
