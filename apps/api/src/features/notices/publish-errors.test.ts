import { randomUUID } from 'node:crypto'

import { Procedure, type ErrorMap } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { drizzle } from 'drizzle-orm/pglite'
import { Layer, ManagedRuntime } from 'effect'
import { assert, beforeAll, expect, it } from 'vitest'

import { AuthzService } from '#infra/authz.layer'
import {
  createAccessMetaInterceptor,
  createOrpcEffectContextFromBase,
  ORPC_ERROR_STATUS_MAP,
} from '#shared/orpc'
import { loadPrincipalFromDb } from '#shared/principal-loader'
import type { AppRouterContext } from '#shared/router-context'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { auditLayerStub } from '#testing/stubs/audit.stub'
import { adminContract } from '@verluma/contract'
import { notices } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { adminRouter } from './router.ts'
import { getNoticeById } from './service.ts'

const publishedId = randomUUID()
const emptyAudienceId = randomUUID()
const staleId = randomUUID()
let audienceVersion: string
const declared = adminContract.notices.publish['~orpc'].errorMap
let context: AppRouterContext

beforeAll(async () => {
  const harness = await createPgliteTestHarness()
  const db = drizzle({ client: harness.pg })
  await seedDatabase(db)
  await db.insert(notices).values([
    { id: staleId, title: '已修改', content: '正文' },
    { id: publishedId, title: '已发布', content: '正文', status: 'published' },
    { id: emptyAudienceId, title: '未选择角色', content: '正文', targetScope: 'roles' },
  ])
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(harness.dbLayer, AuthzService.layer, auditLayerStub()),
  )
  audienceVersion = (await runtime.runPromise(getNoticeById(emptyAudienceId))).version
  context = createOrpcEffectContextFromBase(await runtime.context(), {
    requestContext: {
      traceId: 'trace-publish-errors',
      ipAddress: null,
      userAgent: null,
      authMode: 'cookie',
      sessionId: 'session-publish-errors',
      user: await runtime.runPromise(loadPrincipalFromDb(SEED_IDS.userSuperAdmin)),
    },
  }) as AppRouterContext
  return async () => {
    await runtime.dispose()
    await harness.close()
  }
})

async function publishNoticeRpc(id: string, errorMap?: ErrorMap) {
  const publish = errorMap
    ? new Procedure({ ...adminRouter.publish['~orpc'], errorMap })
    : adminRouter.publish
  const handler = new RPCHandler<AppRouterContext>(
    { admin: { notices: { publish } } },
    {
      errorStatuses: ORPC_ERROR_STATUS_MAP,
      clientInterceptors: [createAccessMetaInterceptor('rpc')],
    },
  )
  const request = new Request('http://localhost/admin/notices/publish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      json: { id, expectedVersion: id === emptyAudienceId ? audienceVersion : 'a'.repeat(64) },
    }),
  })
  const { response } = await handler.handle(request, { context })
  assert.isDefined(response)
  return { status: response.status, body: await response.json() }
}

it.each([
  ['VALIDATION_ERROR', 400, '非法 ID'],
  ['NOT_FOUND', 404, randomUUID()],
  ['STATE_TRANSITION_CONFLICT', 409, publishedId],
  ['OPTIMISTIC_LOCK_CONFLICT', 409, staleId],
  ['UNPROCESSABLE_ENTITY', 422, emptyAudienceId],
] satisfies [keyof typeof declared, number, string][])(
  '公告发布应声明 %s（HTTP %i），漏声明时 oRPC 必须能识别',
  async (code, status, id) => {
    const { [code]: declaration, ...remaining } = declared
    expect(declaration).toBeDefined()
    const result = await publishNoticeRpc(id)
    expect(result).toMatchObject({ status, body: { json: { code, defined: true } } })

    // 状态表独立于过程契约。仅在副本移除当前声明，同一请求仍返回原码和状态，但不再是已声明错误。
    const omitted = await publishNoticeRpc(id, remaining)
    expect(omitted).toMatchObject({ status, body: { json: { code, defined: false } } })
  },
)
