import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { Clock, Effect, Layer, ManagedRuntime } from 'effect'
import Fastify from 'fastify'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { runEnterpriseJob } from '#features/enterprise-identity/module'
import {
  drainEnterpriseEvents,
  enqueueEnterpriseEvent,
} from '#features/enterprise-identity/notifications'
import type { DirectoryReader } from '#features/enterprise-identity/service'
import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { sealCredentials } from '#infra/enterprise-identity/credentials'
import { EnvService, parseEnv } from '#infra/env'
import { createOutboxDispatchTask } from '#infra/outbox'
import { SessionStoreService } from '#infra/session-store'
import { WEBHOOK_PROCESS_TASK_DESC } from '#infra/webhook.layer'
import { CurrentTenant } from '#shared/tenant'
import { hasDepartmentScope } from '#testing/module-availability'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { createHatchetStub } from '#testing/stubs/hatchet.stub'
import { redisLayerStub } from '#testing/stubs/index'
import { enterpriseConnectors, enterpriseSyncRuns, outboxEvents } from '@verluma/db/schema'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import { enterpriseEventPlugin } from './enterprise-events.plugin.ts'

const appId = 'fixture-app'
const corp = 'fixture-enterprise'
const tenantId = randomUUID()
const key = randomBytes(32)
const keyring = { active: 'v1', keys: { v1: randomBytes(32).toString('base64') } }
const credentials = {
  appSecret: 'fixture-secret',
  token: 'fixture-token',
  aesKey: key.toString('base64').slice(0, -1),
}
const callbacks = [
  { connectorId: randomUUID(), mode: 'dingtalk' },
  { connectorId: randomUUID(), mode: 'feishu' },
  { connectorId: randomUUID(), mode: 'wecom_sync', agentId: '8' },
] as const
const otherTenant = randomUUID()
const otherDing = randomUUID()
const standardWecom = randomUUID()
const mapping = {
  roots: ['101'],
  departments: [{ externalId: '101', departmentId: SEED_IDS.deptRd }],
  primaryOverrides: [],
  links: [],
  rules: [],
  allowCreate: true,
}
const url = (id: string) => '/api/enterprise/events/' + id
const ding = url(callbacks[0].connectorId)
const feishu = url(callbacks[1].connectorId)
const wecom = url(callbacks[2].connectorId)
let now: number

function encrypt(text: string, receiver: string) {
  const payload = Buffer.from(text)
  const prefix = randomBytes(20)
  prefix.writeUInt32BE(payload.length, 16)
  const raw = Buffer.concat([prefix, payload, Buffer.from(receiver)])
  const pad = 32 - (raw.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  return Buffer.concat([
    cipher.update(Buffer.concat([raw, Buffer.alloc(pad, pad)])),
    cipher.final(),
  ]).toString('base64')
}
function signed(encrypt: string, timestamp = String(Math.floor(now / 1000)), nonce = 'nonce') {
  const msg_signature = createHash('sha1')
    .update([credentials.token, timestamp, nonce, encrypt].sort().join(''))
    .digest('hex')
  return { timestamp, nonce, msg_signature }
}
function dingRequest(overrides: Record<string, string> = {}, receiver = appId, time = String(now)) {
  const cipher = encrypt(
    JSON.stringify({
      EventType: 'label_user_change',
      CorpId: corp,
      eventId: 'ding-event',
      ...overrides,
    }),
    receiver,
  )
  return {
    method: 'POST' as const,
    url: ding,
    query: signed(cipher, time),
    payload: { encrypt: cipher },
  }
}
function checkDingReply(body: string) {
  const { encrypt, nonce, timeStamp, msg_signature } = JSON.parse(body)
  expect(msg_signature).toBe(signed(encrypt, timeStamp, nonce).msg_signature)
  const decoder = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  const bytes = Buffer.concat([decoder.update(Buffer.from(encrypt, 'base64')), decoder.final()])
  expect(bytes.readUInt32BE(16)).toBe(7)
  expect(bytes.subarray(20, -bytes.at(-1)!).toString()).toBe('success' + appId)
}
function feishuRequest(headers: Record<string, string> = {}, challenge = false) {
  const iv = randomBytes(16)
  const cipher = createCipheriv(
    'aes-256-cbc',
    createHash('sha256').update(credentials.aesKey).digest(),
    iv,
  )
  const content = challenge
    ? { type: 'url_verification', token: credentials.token, challenge: 'verify', ...headers }
    : {
        schema: '2.0',
        header: {
          app_id: appId,
          tenant_key: corp,
          token: credentials.token,
          event_id: 'feishu-event',
          event_type: 'contact.user.deleted_v3',
          ...headers,
        },
        event: {},
      }
  const encrypt = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(content)),
    cipher.final(),
  ]).toString('base64')
  const payload = JSON.stringify({ encrypt }, null, 2) + '\n'
  const timestamp = String(Math.floor(now / 1000))
  const nonce = 'nonce'
  const signature = createHash('sha256')
    .update(timestamp + nonce + credentials.aesKey + payload)
    .digest('hex')
  return {
    method: 'POST' as const,
    url: feishu,
    payload,
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': timestamp,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  }
}
function xml(name: string, content: string) {
  return `<${name}><![CDATA[${content}]]></${name}>`
}
function wxRequest(change = 'update_user', target = corp, extra = '', receiver = corp) {
  const plain = `<xml>${xml('ToUserName', target)}${xml('FromUserName', 'sys')}<CreateTime>1234567890</CreateTime>${xml('MsgType', 'event')}${xml('Event', 'change_contact')}${xml('ChangeType', change)}${extra}</xml>`
  const cipher = encrypt(plain, receiver)
  return {
    method: 'POST' as const,
    url: wecom,
    query: signed(cipher),
    headers: { 'content-type': 'text/xml' },
    payload: `<xml>${xml('ToUserName', corp)}${xml('Encrypt', cipher)}<AgentID>8</AgentID></xml>`,
  }
}
const read = vi.fn<DirectoryReader>(async () => ({ complete: true, members: [] }))

async function build(harness: PgliteTestHarness, file?: string, shutdownSignal?: AbortSignal) {
  const env = parseEnv({
    NODE_ENV: 'test',
    ADMIN_ORIGIN: 'http://localhost:5173',
    APP_PUBLIC_URL: 'http://localhost:3000',
    BETTER_AUTH_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'test',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    ENTERPRISE_SYNC_CONFIG_FILE: file,
    ENTERPRISE_GRANT_TTL_SECONDS: '3600',
    ENTERPRISE_EXPANSION_THRESHOLD: '1',
  })
  const redis = redisLayerStub()
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(EnvService, env),
      harness.dbLayer,
      redis,
      SessionStoreService.layer.pipe(Layer.provide(harness.dbLayer)),
      AuditService.layerLive.pipe(Layer.provide(harness.dbLayer)),
      AuthzService.layer.pipe(Layer.provide(redis)),
    ),
  )
  const app = Fastify()
  app.addHook('onClose', async () => runtime.dispose())
  await app.register(enterpriseEventPlugin, {
    env,
    baseContext: await runtime.context(),
    maxBodySize: 65536,
    shutdownSignal,
  })
  return { app, runtime }
}

describe.skipIf(!hasDepartmentScope)('企业通讯录加密回调', () => {
  let harness: PgliteTestHarness
  let file: string
  let app: Awaited<ReturnType<typeof build>>['app']
  let runtime: Awaited<ReturnType<typeof build>>['runtime']
  const drain = (connectorId: string, tenant = tenantId) =>
    runtime.runPromise(
      drainEnterpriseEvents(connectorId, keyring, read).pipe(
        Effect.provideService(CurrentTenant, { tenantId: tenant }),
      ),
    )
  const queue = () => drizzle({ client: harness.pg }).select().from(outboxEvents)
  const retryNow = (id: string) =>
    drizzle({ client: harness.pg })
      .update(outboxEvents)
      .set({ nextAttemptAt: sql`now()` })
      .where(eq(outboxEvents.id, id))

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    const db = drizzle({ client: harness.pg })
    await seedDatabase(db)
    const sources = callbacks.map(({ connectorId: id, mode }) => ({
      id,
      tenantId,
      platform: mode === 'wecom_sync' ? ('wecom' as const) : mode,
      appId,
      enterpriseId: corp,
    }))
    sources.push(
      { id: otherDing, tenantId: otherTenant, enterpriseId: corp, platform: 'dingtalk', appId },
      { id: standardWecom, tenantId, enterpriseId: corp, platform: 'wecom', appId: 'ordinary' },
    )
    await db.insert(enterpriseConnectors).values(
      sources.map((source) => ({
        ...source,
        credentials: sealCredentials(source, keyring, credentials),
      })),
    )
    await db.insert(enterpriseSyncRuns).values(
      sources.map(({ id, tenantId }) => ({
        tenantId,
        connectorId: id,
        actorId: SEED_IDS.userSuperAdmin,
        version: 0n,
        state: 'applied' as const,
        report: { mapping, trigger: 'apply' },
      })),
    )
    const directory = await mkdtemp(join(tmpdir(), 'verluma-events-'))
    file = join(directory, 'config.json')
    await writeFile(
      file,
      JSON.stringify({
        tenantId,
        keyring,
        callbacks: [...callbacks, { connectorId: otherDing, mode: 'dingtalk' }],
      }),
      { mode: 0o600 },
    )
    const instance = await build(harness, file)
    app = instance.app
    runtime = instance.runtime
    return async () => {
      await app.close()
      await rm(directory, { recursive: true, force: true })
      await harness.close()
    }
  }, 60000)
  beforeEach(async () => {
    now = await Effect.runPromise(Clock.currentTimeMillis)
    read.mockClear()
    await harness.pg.exec('truncate outbox_events')
  })
  it('未启用、未列入回调或普通企微应用没有通讯录事件入口', async () => {
    const { app: disabled } = await build(harness)
    expect((await disabled.inject(dingRequest())).statusCode).toBe(404)
    await disabled.close()
    expect((await app.inject({ ...wxRequest(), url: url(standardWecom) })).statusCode).toBe(404)
    expect((await app.inject({ ...wxRequest(), url: ding })).statusCode).toBe(403)
    expect(await queue()).toEqual([])
  })
  it('配置的连接器属于其他租户时，即使签名正确也拒绝', async () => {
    const request = dingRequest()
    const reply = await app.inject({
      ...request,
      url: url(otherDing),
      query: { ...request.query, tenantId: otherTenant },
    })
    expect(reply.statusCode).toBe(503)
    expect(reply.body).toBe('')
    expect(await queue()).toEqual([])
  })
  it('持久化前停机或入队失败不确认，重投可重新入队', async () => {
    const controller = new AbortController()
    const { app: instance } = await build(harness, file, controller.signal)
    controller.abort()
    expect((await instance.inject(dingRequest({ eventId: 'stopped' }))).statusCode).toBe(503)
    await instance.close()
    await harness.pg.exec('alter table outbox_events add constraint reject_write check (false)')
    try {
      expect((await app.inject(dingRequest({ eventId: 'stopped' }))).statusCode).toBe(503)
    } finally {
      await harness.pg.exec('alter table outbox_events drop constraint reject_write')
    }
    expect(await queue()).toHaveLength(0)
    checkDingReply((await app.inject(dingRequest({ eventId: 'stopped' }))).body)
    expect(await queue()).toHaveLength(1)
  })
  it('Worker 停机时中断反查，已确认的事件仍可在重启后补偿', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<AbortSignal>()
    read.mockImplementationOnce(
      (_app, _credentials, _query, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
          started.resolve(signal)
        }),
    )
    checkDingReply((await app.inject(dingRequest({ eventId: 'interrupted' }))).body)
    const pending = runtime.runPromise(
      runEnterpriseJob({ tenantId, connectorId: callbacks[0].connectorId }, keyring, read),
      { signal: controller.signal },
    )
    const reading = await started.promise
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    expect(reading.aborted).toBe(true)
    const [claimed] = await queue()
    expect(claimed).toMatchObject({
      attempts: 1,
      deliveredAt: null,
      lastError: expect.stringContaining('重试'),
    })
    await retryNow(claimed!.id)
    await drain(callbacks[0].connectorId)
    expect(read).toHaveBeenCalledTimes(2)
    expect((await queue())[0]?.deliveredAt).not.toBeNull()
  })
  it('三方 URL 验证不触发业务，拒绝不匹配的飞书 Token 和企微接收方', async () => {
    checkDingReply((await app.inject(dingRequest({ EventType: 'check_url' }))).body)
    const verify = (token: string) =>
      app.inject({
        ...feishuRequest({ token }, true),
        headers: { 'content-type': 'application/json' },
      })
    expect((await verify(credentials.token)).json()).toEqual({ challenge: 'verify' })
    expect((await verify('bad-token')).statusCode).toBe(403)
    const get = (receiver: string) => {
      const echostr = encrypt('wechat-challenge', receiver)
      return app.inject({ method: 'GET', url: wecom, query: { ...signed(echostr), echostr } })
    }
    expect((await get(corp)).body).toBe('wechat-challenge')
    expect((await get('other')).statusCode).toBe(403)
    expect(await queue()).toEqual([])
  })
  it('拒绝时间过期、签名异常、接收方错误、企业错误及未知钉钉事件', async () => {
    const request = dingRequest()
    const replies = await Promise.all([
      app.inject({ ...request, query: { ...request.query, msg_signature: 'wrong' } }),
      app.inject(dingRequest({}, appId, String(now - 310000))),
      app.inject(dingRequest({}, 'other-app')),
      app.inject(dingRequest({ CorpId: 'other' })),
      app.inject(dingRequest({ EventType: 'unknown' })),
    ])
    for (const res of replies) {
      expect(res.statusCode).toBe(403)
      expect(res.body).toBe('')
    }
    expect(await queue()).toEqual([])
  })
  it('飞书严格按原始字节验签，拒绝无签名、错误应用、错误租户及错误 Token', async () => {
    const request = feishuRequest()
    const replies = await Promise.all([
      app.inject({ ...request, payload: request.payload.trim() }),
      app.inject({ ...request, headers: { 'content-type': 'application/json' } }),
      ...['app_id', 'tenant_key', 'token', 'event_type'].map((key) =>
        app.inject(feishuRequest({ [key]: 'bad' })),
      ),
    ])
    expect(replies.map((r) => r.statusCode)).toEqual([403, 403, 403, 403, 403, 403])
    expect(await queue()).toEqual([])
  })
  it('企微 URL 验证不能回显已签名的通讯录消息', async () => {
    const request = wxRequest()
    const echostr = request.payload.split('<Encrypt><![CDATA[')[1]!.split(']]>')[0]!
    const reply = await app.inject({
      method: 'GET',
      url: wecom,
      query: { ...request.query, echostr },
    })
    expect(reply.statusCode).toBe(403)
    expect(reply.body).toBe('')
    expect(await queue()).toEqual([])
  })
  it('企微拒绝错配的接收方、应用、DTD、重复字段及非通讯录事件', async () => {
    const request = wxRequest()
    const replies = await Promise.all([
      app.inject({ ...request, payload: request.payload.replace('>8<', '>9<') }),
      app.inject({ ...request, payload: '<!DOCTYPE xml>' + request.payload }),
      app.inject(wxRequest('update_user', 'other')),
      app.inject(wxRequest('update_user', corp, xml('ToUserName', corp))),
      app.inject(wxRequest('update_user', corp, '', 'other')),
      app.inject(wxRequest('unknown')),
    ])
    expect(replies.map((r) => r.statusCode)).toEqual([403, 403, 403, 403, 403, 403])
    expect(await queue()).toEqual([])
  })
  it('确认飞书事件时只持久化去重摘要，不发起同步读取', async () => {
    const db = drizzle({ client: harness.pg })
    const versions = () =>
      db
        .select({ version: enterpriseConnectors.version })
        .from(enterpriseConnectors)
        .where(eq(enterpriseConnectors.id, callbacks[1].connectorId))
    const before = await versions()
    const request = feishuRequest({ event_id: 'pending-1' })
    const replies = await Promise.all([app.inject(request), app.inject(request)])
    expect(replies.map((res) => res.statusCode)).toEqual([200, 200])
    expect(await versions()).toEqual(before)
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.subjectId, callbacks[1].connectorId))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.deliveredAt).toBeNull()
    expect(JSON.stringify(rows)).not.toContain('pending-1')
  })
  it('其他租户与 Hatchet 投递器均不能误领或清理企业事件，反查失败退避重试', async () => {
    const { connectorId } = callbacks[0]
    read.mockResolvedValueOnce({ complete: false, members: [] })
    checkDingReply((await app.inject(dingRequest())).body)
    expect(await drain(connectorId, otherTenant)).toBe(0)
    const hatchet = createHatchetStub()
    const dispatch = createOutboxDispatchTask([WEBHOOK_PROCESS_TASK_DESC])
    await runtime.runPromise(
      dispatch
        .execute(
          {},
          {
            taskName: 'system.outbox.dispatch',
            runId: 'probe',
            traceId: 'outbox',
            attempt: 1,
            signal: new AbortController().signal,
          },
        )
        .pipe(Effect.provide(hatchet.layer)),
    )
    expect(hatchet.controller.enqueued).toEqual([])
    expect(await queue()).toMatchObject([{ attempts: 0, deliveredAt: null }])
    await drain(connectorId)
    const [failed] = await queue()
    expect(failed).toMatchObject({
      attempts: 1,
      deliveredAt: null,
      lastError: expect.stringContaining('重试'),
    })
    checkDingReply((await app.inject(dingRequest())).body)
    expect(await drain(connectorId)).toBe(0)
    await retryNow(failed!.id)
    await drain(connectorId)
    expect((await queue())[0]).toMatchObject({
      attempts: 2,
      lastError: null,
      deliveredAt: expect.anything(),
    })
    checkDingReply((await app.inject(dingRequest())).body)
    await drain(connectorId)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it('同一轮合并反查，反查中入队的事件不能被提前确认，已处理的单条重投不重复读取', async () => {
    const { connectorId } = callbacks[0]
    const stream = (eventId: string) =>
      runtime.runPromise(
        enqueueEnterpriseEvent(connectorId, 'dingtalk', 'stream', eventId).pipe(
          Effect.provideService(CurrentTenant, { tenantId }),
        ),
      )
    await Promise.all([stream('a'), stream('b'), stream('b')])
    const started = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    read.mockImplementationOnce(async () => {
      started.resolve()
      await done.promise
      return { complete: true, members: [] }
    })
    const batch = drain(connectorId)
    await started.promise
    expect(await drain(connectorId)).toBe(0)
    await stream('c')
    done.resolve()
    expect(await batch).toBe(2)
    expect(read).toHaveBeenCalledTimes(1)
    expect((await queue()).filter((row) => !row.deliveredAt)).toHaveLength(1)
    await stream('b')
    expect(await drain(connectorId)).toBe(2)
    expect(read).toHaveBeenCalledTimes(2)
    await stream('a')
    await stream('c')
    await drain(connectorId)
    expect(read).toHaveBeenCalledTimes(2)
  })
  it('扩权拦截已持久化后保留人工核对，重投不会反复拉取', async () => {
    const { connectorId } = callbacks[1]
    read.mockResolvedValueOnce({
      complete: true,
      members: [
        {
          subjectId: 'new',
          status: 'active',
          primaryId: '101',
          departmentIds: ['101'],
          leaderDepartmentIds: [],
          roles: [],
        },
      ],
    })
    const notify = () => app.inject(feishuRequest({ event_id: 'hold' }))
    expect((await notify()).statusCode).toBe(200)
    await drain(connectorId)
    const db = drizzle({ client: harness.pg })
    const reports = await db
      .select()
      .from(enterpriseSyncRuns)
      .where(eq(enterpriseSyncRuns.connectorId, connectorId))
    expect(reports).toContainEqual(
      expect.objectContaining({
        state: 'blocked',
        report: expect.objectContaining({ hold: true, processed: 1, total: 1 }),
      }),
    )
    expect((await queue())[0]).toMatchObject({ deliveredAt: expect.anything(), lastError: null })
    expect((await notify()).statusCode).toBe(200)
    await drain(connectorId)
    expect(read).toHaveBeenCalledTimes(1)
  })
  it('飞书和企微改用新密文重投时按事件 ID 或明文摘要去重，批次不保存凭证和消息原文', async () => {
    expect((await app.inject(feishuRequest())).json()).toEqual({})
    expect((await app.inject(feishuRequest())).json()).toEqual({})
    expect((await app.inject(wxRequest())).body).toBe('success')
    expect((await app.inject(wxRequest())).body).toBe('success')
    expect(await queue()).toHaveLength(2)
    await drain(callbacks[1].connectorId)
    await drain(callbacks[2].connectorId)
    expect(read.mock.calls.map(([app]) => app.platform)).toEqual(['feishu', 'wecom'])
    const db = drizzle({ client: harness.pg })
    const reports = await db
      .select({ report: enterpriseSyncRuns.report })
      .from(enterpriseSyncRuns)
      .where(eq(enterpriseSyncRuns.tenantId, tenantId))
    const raw = JSON.stringify([reports, await queue()])
    expect(raw).toContain('"trigger":"callback"')
    expect(raw).toContain('eventHash')
    for (const sensitive of [
      ...Object.values(credentials),
      'feishu-event',
      'update_user',
      'ding-event',
    ]) {
      expect(raw).not.toContain(sensitive)
    }
  })
})
