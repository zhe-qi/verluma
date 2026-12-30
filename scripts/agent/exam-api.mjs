// 由验收端通过标准输入在候选工程的 apps/api 包内运行，使用候选工程的契约、路由和迁移。
import process from 'node:process'

import { RPCHandler } from '@orpc/server/fetch'
import { Context, Effect, Layer, ManagedRuntime } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { createAppRouters } from '#router'
import {
  createAccessMetaInterceptor,
  createOrpcEffectContextFromBase,
  ORPC_ERROR_STATUS_MAP,
} from '#shared/orpc'
import { SseHubService } from '#shared/sse-hub'
import { createPgliteTestHarness } from '#testing/pglite-harness'
import { redisLayerStub } from '#testing/stubs/redis.stub'

const { checkCrud, checkFilter, checkNotice } = await import(process.argv[3])
const task = process.argv[2]
const ids = [1, 2, 3, 4].map((n) => '0195b4e2-0000-7000-8000-00000000000' + n)
const admin = {
  id: ids[0],
  name: 'exam_a',
  departmentId: null,
  email: null,
  roles: [],
  isSuperAdmin: true,
  isDisabled: false,
}
const member = {
  ...admin,
  id: ids[1],
  name: 'exam_b',
  isSuperAdmin: false,
  roles: [
    {
      id: ids[2],
      code: 'reader',
      dataScope: task === 'crud' ? 'ALL' : 'SELF_ONLY',
      scopeOverrides: [],
      customDepartmentIds: [],
      permissions: [task === 'crud' ? 'product:read' : 'user:read'],
    },
  ],
}
// 进程内客户端的 ORPCError 只有错误码。经过 RPCHandler 才能同时核对 HTTP 状态。
const handler = new RPCHandler(
  { admin: createAppRouters().admin },
  {
    errorStatuses: ORPC_ERROR_STATUS_MAP,
    clientInterceptors: [createAccessMetaInterceptor('rpc')],
  },
)
function client(base, user) {
  const call = (path) => async (input) => {
    const context = createOrpcEffectContextFromBase(base, {
      requestContext: {
        user,
        traceId: 'exam',
        authMode: 'cookie',
        sessionId: 'exam',
        ipAddress: null,
        userAgent: null,
      },
    })
    const request = new Request('http://localhost/admin/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    })
    const { response } = await handler.handle(request, { context })
    if (!response) {
      throw new Error('未找到管理端操作 ' + path)
    }
    const { json } = await response.json()
    if (!response.ok) {
      throw Object.assign(new Error(path + ' 请求失败'), {
        status: response.status,
        code: json.code,
      })
    }
    return json
  }
  return {
    listUsers: call('users/list'),
    products: {
      create: call('products/create'),
      update: call('products/update'),
      list: call('products/list'),
    },
    notices: {
      create: call('notices/create'),
      getById: call('notices/getById'),
      publish: call('notices/publish'),
      revoke: call('notices/revoke'),
    },
    unreadSummary: call('notifications/unreadSummary'),
  }
}

async function exercise(push) {
  const notices = push ? await import('#features/notices/module') : undefined
  const harness = await createPgliteTestHarness()
  const { dbLayer, pg } = harness
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      dbLayer,
      AuthzService.layer,
      redisLayerStub(),
      notices
        ? SseHubService.layer({
            subscribeBroadcast: false,
            filterNoticeRecipients: notices.moduleManifest.contributes.sseNoticeAudience,
          }).pipe(Layer.provide(dbLayer))
        : Layer.empty,
      AuditService.layerLive.pipe(Layer.provide(dbLayer)),
    ),
  )
  try {
    await pg.query(
      `insert into "user" (id, username, name, is_super_admin, two_factor_enabled, status) values
      ($1,'exam_a','exam_a',true,true,'active'),($2,'exam_b','exam_b',false,false,'active'),
      ($3,'exam_c','exam_c',false,true,'disabled'),($4,'other','other',false,false,'active')`,
      ids,
    )
    const base = await runtime.context()
    const writer = client(base, admin)
    const reader = client(base, member)
    if (task === 'filter') {
      return await checkFilter(writer.listUsers, reader.listUsers, ids)
    }
    if (task === 'crud') {
      return await checkCrud(writer.products, reader.products, async () => ({
        products: (await pg.query('select * from products order by id')).rows,
        audit: (await pg.query('select * from audit_logs order by id')).rows,
      }))
    }
    const count = async () => (await reader.unreadSummary()).noticeUnreadCount
    if (!push) {
      return await checkNotice(writer.notices, count)
    }
    // 让真实受众筛选和本机订阅先投递。回查完成前不放行下一条提交钩子，避免调度掩盖旧计数。
    const hub = Context.get(base, SseHubService)
    const received = []
    const reads = []
    const stop = hub.subscribe(member.id, (message) => {
      reads.push(count().then((n) => received.push([message.event, message.data.noticeId, n])))
    })
    try {
      const observed = SseHubService.of({
        ...hub,
        publishNotice: (...args) =>
          hub
            .publishNotice(...args)
            .pipe(Effect.tap(() => Effect.promise(() => Promise.all(reads.splice(0))))),
      })
      const publisher = client(Context.add(base, SseHubService, observed), admin)
      await checkNotice(publisher.notices, count, received)
    } finally {
      stop?.()
    }
  } finally {
    await runtime.dispose()
    await harness.close()
  }
}
await exercise(false)
if (task === 'notice-push') {
  await exercise(true)
}
