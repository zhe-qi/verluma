import { it } from '@effect/vitest'
import { drizzle } from 'drizzle-orm/pglite'
import { Cause, Effect, Exit, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect } from 'vitest'

import { AuditService, type AuditLogInput } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { RedisService } from '#infra/redis.layer'
import { authorizeAction } from '#shared/data-scope'
import { isAppErrorLike } from '#shared/errors'
import {
  CurrentActor,
  CurrentRequestContext,
  type AuthenticatedUser,
  type RequestContext,
} from '#shared/request-context'
import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import { WATERMARK_TRACE_CODE_PATTERN } from '@verluma/contract'
import { SEED_IDS, seedDatabase } from '@verluma/db/seed'

import {
  attachExportWatermarkFileHash,
  issueExportWatermarkRecord,
  issueWatermark,
  listWatermarkRecords,
  lookupWatermark,
  reportWatermarkTamper,
} from './service.ts'

const adminActor: AuthenticatedUser = {
  id: SEED_IDS.userSuperAdmin,
  email: 'admin@verluma.dev',
  name: '系统超管',
  departmentId: SEED_IDS.deptHq,
  isSuperAdmin: true,
  isDisabled: false,
  dataScope: 'ALL',
  visibleDepartmentIds: [],
  roles: [],
}

const memberActor: AuthenticatedUser = {
  id: SEED_IDS.userMember,
  email: 'member@verluma.dev',
  name: '普通成员',
  departmentId: SEED_IDS.deptRdBackend,
  isSuperAdmin: false,
  isDisabled: false,
  dataScope: 'SELF_ONLY',
  visibleDepartmentIds: [],
  roles: [
    {
      id: SEED_IDS.roleMember,
      code: 'member',
      permissions: ['dict:read'],
    },
  ],
}

function makeRequestContext(actor: AuthenticatedUser, sessionId: string): RequestContext {
  return {
    traceId: `trace-wm-${sessionId}`,
    sessionId,
    ipAddress: '10.20.30.40',
    userAgent: 'VerlumaVitest/1.0',
    authMode: 'cookie',
    user: actor,
  }
}

describe('watermarks 切片服务集成测试（签发、反查权限、篡改限频与导出关联）', () => {
  let harness: PgliteTestHarness

  beforeAll(async () => {
    harness = await createPgliteTestHarness()
    await seedDatabase(drizzle({ client: harness.pg }))
  })

  afterAll(async () => {
    await harness.close()
  })

  function buildLayer(actor: AuthenticatedUser, sessionId: string, auditSink: AuditLogInput[]) {
    return Layer.mergeAll(
      harness.dbLayer,
      RedisService.layerStub(),
      AuditService.layerStub(auditSink),
      AuthzService.layer,
      Layer.succeed(CurrentActor, actor),
      Layer.succeed(CurrentRequestContext, makeRequestContext(actor, sessionId)),
    )
  }

  it.effect('签发短追踪码不含 PII，同会话同路径复用缓存且可按追踪码/payloadId 反查操作者', () => {
    const auditSink: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const first = yield* issueWatermark({ pagePath: '/example?page=2#top' })
          expect(first.traceCode).toMatch(WATERMARK_TRACE_CODE_PATTERN)
          expect(first.payloadId).toBeGreaterThanOrEqual(1)
          expect(first.issuedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
          // 响应中绝不泄露任何 PII 字段
          expect(JSON.stringify(first)).not.toContain('member@verluma.dev')
          expect(JSON.stringify(first)).not.toContain('普通成员')

          // 同会话同路径在 TTL 内复用同一条记录，避免刷新刷爆表
          const second = yield* issueWatermark({ pagePath: '/example' })
          expect(second.traceCode).toBe(first.traceCode)
          expect(second.payloadId).toBe(first.payloadId)

          // 按追踪码与 payloadId 分别反查操作者与部门上下文
          const byCode = yield* lookupWatermark({ traceCode: first.traceCode })
          expect(byCode.userId).toBe(memberActor.id)
          expect(byCode.userName).toBe('研发成员')
          expect(byCode.departmentId).toBe(SEED_IDS.deptRdBackend)
          expect(byCode.departmentName).toBeTruthy()
          expect(byCode.pagePath).toBe('/example')
          expect(byCode.ipAddress).toBe('10.20.30.40')
          expect(byCode.userAgent).toBe('VerlumaVitest/1.0')

          const byPayload = yield* lookupWatermark({ payloadId: first.payloadId })
          expect(byPayload.id).toBe(byCode.id)
          expect(byPayload.traceCode).toBe(first.traceCode)

          // 分页查询返回该条记录
          const page = yield* listWatermarkRecords({
            page: 1,
            pageSize: 10,
            sortBy: 'issuedAt',
            sortOrder: 'desc',
            traceCode: first.traceCode,
          })
          expect(page.items).toHaveLength(1)
          expect(page.items[0]?.traceCode).toBe(first.traceCode)
        }),
      )
      .pipe(Effect.provide(buildLayer(memberActor, 'sess-member-1', auditSink)))
  })

  it.effect('普通成员无 watermark:read 权限被 Cedar 拒绝，超管放行反查', () => {
    const auditSink: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const deniedExit = yield* Effect.exit(
            authorizeAction('watermark:read').pipe(
              Effect.provide(buildLayer(memberActor, 'sess-authz-1', auditSink)),
            ),
          )
          expect(Exit.isFailure(deniedExit)).toBe(true)
          if (Exit.isFailure(deniedExit)) {
            const err = Cause.squash(deniedExit.cause)
            expect(isAppErrorLike(err) && err.code).toBe('FORBIDDEN')
          }

          const allowedActor = yield* authorizeAction('watermark:read').pipe(
            Effect.provide(buildLayer(adminActor, 'sess-authz-2', auditSink)),
          )
          expect(allowedActor.id).toBe(adminActor.id)
        }),
      )
      .pipe(Effect.provide(harness.dbLayer))
  })

  it.effect('篡改上报校验归属人、写审计日志并抑制同类刷屏风暴', () => {
    const auditSink: AuditLogInput[] = []
    const sharedLayer = Layer.mergeAll(
      harness.dbLayer,
      RedisService.layerStub(),
      AuditService.layerStub(auditSink),
      AuthzService.layer,
    )
    const memberCtxLayer = Layer.mergeAll(
      Layer.succeed(CurrentActor, memberActor),
      Layer.succeed(CurrentRequestContext, makeRequestContext(memberActor, 'sess-tamper-1')),
    )
    const adminCtxLayer = Layer.mergeAll(
      Layer.succeed(CurrentActor, adminActor),
      Layer.succeed(CurrentRequestContext, makeRequestContext(adminActor, 'sess-tamper-admin')),
    )

    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const issued = yield* issueWatermark({ pagePath: '/example' }).pipe(
            Effect.provide(memberCtxLayer),
          )

          // 冒用他人追踪码上报必须被 403 拒绝且不写审计日志
          const forgedExit = yield* Effect.exit(
            reportWatermarkTamper({
              traceCode: issued.traceCode,
              pagePath: '/example',
              reason: 'removed',
              consecutiveCount: 3,
            }).pipe(Effect.provide(adminCtxLayer)),
          )
          expect(Exit.isFailure(forgedExit)).toBe(true)
          if (Exit.isFailure(forgedExit)) {
            const err = Cause.squash(forgedExit.cause)
            expect(isAppErrorLike(err) && err.code).toBe('FORBIDDEN')
          }
          expect(auditSink).toHaveLength(0)

          // 本人首次上报成功写入 1 条审计日志
          const firstReport = yield* reportWatermarkTamper({
            traceCode: issued.traceCode,
            pagePath: '/example',
            reason: 'hidden',
            consecutiveCount: 2,
            detail: { opacity: '0', visibility: 'hidden' },
          }).pipe(Effect.provide(memberCtxLayer))
          expect(firstReport).toEqual({ accepted: true, throttled: false })
          expect(auditSink).toHaveLength(1)
          expect(auditSink[0]?.resourceType).toBe('watermark_record')
          expect(auditSink[0]?.action).toBe('watermark:tamper-report')

          // 冷却窗口内同类重复上报被限频抑制，不再写入审计表
          const secondReport = yield* reportWatermarkTamper({
            traceCode: issued.traceCode,
            pagePath: '/example',
            reason: 'hidden',
            consecutiveCount: 3,
          }).pipe(Effect.provide(memberCtxLayer))
          expect(secondReport).toEqual({ accepted: true, throttled: true })
          expect(auditSink).toHaveLength(1)
        }),
      )
      .pipe(Effect.provide(sharedLayer))
  })

  it.effect('导出水印签发并回填文件 SHA-256 后支持按文件哈希反查', () => {
    const auditSink: AuditLogInput[] = []
    return harness
      .runInRollbackTx(() =>
        Effect.gen(function* () {
          const record = yield* issueExportWatermarkRecord({
            userId: adminActor.id,
            departmentId: adminActor.departmentId,
            jobType: 'dicts',
          })
          const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
          const updated = yield* attachExportWatermarkFileHash(record.id, sha256)
          expect(updated).toBe(true)

          const found = yield* lookupWatermark({ fileSha256: sha256 })
          expect(found.id).toBe(record.id)
          expect(found.scene).toBe('export')
          expect(found.pagePath).toBe('export:dicts')
          expect(found.fileSha256).toBe(sha256)
          expect(found.userId).toBe(adminActor.id)
        }),
      )
      .pipe(Effect.provide(buildLayer(adminActor, 'sess-export-1', auditSink)))
  })
})
