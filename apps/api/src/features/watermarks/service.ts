import { randomBytes } from 'node:crypto'

import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { RedisService } from '#infra/redis.layer'
import { appError } from '#shared/errors'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import {
  WatermarkPayloadIdSchema,
  WatermarkTraceCodeSchema,
  buildOffsetPage,
  type BlindWatermarkTile,
  type IssueWatermarkInput,
  type IssueWatermarkOutput,
  type ListWatermarkRecordsInput,
  type LookupWatermarkInput,
  type ReportWatermarkTamperInput,
  type ReportWatermarkTamperOutput,
} from '@verluma/contract'

import {
  WATERMARK_CODE_RANDOM_LENGTH,
  WATERMARK_ISSUE_CACHE_TTL_SECONDS,
  WATERMARK_TAMPER_DEDUP_TTL_SECONDS,
  buildExportWatermarkPagePath,
  buildWatermarkIssueCacheKey,
  buildWatermarkIssueRateKey,
  buildWatermarkTamperDedupKey,
  buildWatermarkTamperUserRateKey,
  evaluateIssueRateLimit,
  evaluateTamperOwnership,
  evaluateTamperThrottle,
  formatTraceCodeFromBytes,
  normalizeWatermarkPagePath,
  resolveLookupQuery,
  sanitizeTamperDetail,
  toWatermarkTraceDetail,
} from './logic.ts'
import {
  attachWatermarkFileSha256Repo,
  findWatermarkByTraceCodeRepo,
  insertWatermarkRecordRepo,
  listWatermarkDetailsRepo,
  lookupWatermarkDetailRepo,
} from './repo.ts'

const CachedIssueRecordSchema = z.object({
  traceCode: WatermarkTraceCodeSchema,
  payloadId: WatermarkPayloadIdSchema,
  issuedAt: z.string().min(1),
})

/** 服务端盲水印图块渲染端口（待第三阶段 WASM 基准通过后注入真实实现） */
export type BlindTileRenderer = (payloadId: number) => Effect.Effect<BlindWatermarkTile | null>

const defaultBlindTileRenderer: BlindTileRenderer = () => Effect.succeed(null)

let activeBlindTileRenderer: BlindTileRenderer = defaultBlindTileRenderer

/** 允许基础设施层在启动时装配已通过基准门禁的服务端盲水印图块渲染器 */
export function setBlindTileRenderer(renderer: BlindTileRenderer | null): void {
  activeBlindTileRenderer = renderer ?? defaultBlindTileRenderer
}

function generateTraceCode(): string {
  return formatTraceCodeFromBytes(randomBytes(WATERMARK_CODE_RANDOM_LENGTH * 2))
}

/**
 * 为当前登录用户与目标页面签发短追踪码（含 4 字节盲水印 payloadId）：
 * - 响应严禁包含姓名/邮箱/手机号等 PII；
 * - 同一 `(userId, sessionId, pagePath)` 在 10 分钟窗口内经 Redis 复用，防止刷新页面刷爆记录表；
 * - 单用户签发超过每分钟频控阈值返回 429。
 */
export const issueWatermark = Effect.fn('watermarks.issue')(function* (input: IssueWatermarkInput) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  const pagePath = normalizeWatermarkPagePath(input.pagePath)
  const cacheKey = buildWatermarkIssueCacheKey(actor.id, reqCtx?.sessionId ?? null, pagePath)

  if (Option.isSome(maybeRedis)) {
    const cachedRaw = yield* maybeRedis.value
      .get(cacheKey)
      .pipe(Effect.catch(() => Effect.succeed(null)))
    if (cachedRaw !== null) {
      const parsedJson = yield* Effect.try(() => JSON.parse(cachedRaw) as unknown).pipe(
        Effect.option,
      )
      if (Option.isSome(parsedJson)) {
        const validated = CachedIssueRecordSchema.safeParse(parsedJson.value)
        if (validated.success) {
          const blindTile = yield* activeBlindTileRenderer(validated.data.payloadId)
          return {
            traceCode: validated.data.traceCode,
            payloadId: validated.data.payloadId,
            issuedAt: validated.data.issuedAt,
            blindTile,
          }
        }
      }
      yield* maybeRedis.value.del(cacheKey).pipe(Effect.ignore)
    }

    const rateCount = yield* maybeRedis.value
      .incrWithExpire(buildWatermarkIssueRateKey(actor.id), 60)
      .pipe(Effect.catch(() => Effect.succeed(1)))
    yield* match(evaluateIssueRateLimit(rateCount))
      .with({ kind: 'allowed' }, () => Effect.void)
      .with({ kind: 'limited' }, () =>
        appError(
          'RATE_LIMITED',
          { retryAfterSeconds: 60 },
          {
            why: '短时间内签发页面水印过于频繁',
          },
        ),
      )
      .exhaustive()
  }

  const inserted = yield* insertWatermarkRecordRepo({
    traceCode: generateTraceCode(),
    scene: 'page',
    userId: actor.id,
    departmentId: actor.departmentId,
    pagePath,
    sessionId: reqCtx?.sessionId ?? null,
    traceId: reqCtx?.traceId ?? 'system',
    ipAddress: reqCtx?.ipAddress ?? null,
    userAgent: reqCtx?.userAgent ?? null,
  })

  const issuedAt = inserted.issuedAt.toString()
  if (Option.isSome(maybeRedis)) {
    yield* maybeRedis.value
      .set(
        cacheKey,
        JSON.stringify({
          traceCode: inserted.traceCode,
          payloadId: inserted.payloadId,
          issuedAt,
        }),
        WATERMARK_ISSUE_CACHE_TTL_SECONDS,
      )
      .pipe(Effect.ignore)
  }

  const blindTile = yield* activeBlindTileRenderer(inserted.payloadId)
  return {
    traceCode: inserted.traceCode,
    payloadId: inserted.payloadId,
    issuedAt,
    blindTile,
  } satisfies IssueWatermarkOutput
})

/**
 * 接收前端水印篡改/隐藏告警并限频落库至 `audit_logs`：
 * - 先校验 `traceCode` 归属当前登录主体，防止伪造他人追踪码污染审计日志；
 * - 再经 Redis 按 `(userId, traceCode, reason)` 60s 去重与单用户每分钟 5 条上限抑制日志风暴。
 */
export const reportWatermarkTamper = Effect.fn('watermarks.reportTamper')(function* (
  input: ReportWatermarkTamperInput,
) {
  const actor = yield* CurrentActor
  const audit = yield* AuditService
  const maybeRedis = yield* Effect.serviceOption(RedisService)
  const record = yield* findWatermarkByTraceCodeRepo(input.traceCode)

  yield* match(evaluateTamperOwnership(record, actor.id))
    .with({ kind: 'missing' }, () => appError('NOT_FOUND', { resource: '水印追踪记录' }))
    .with({ kind: 'forbidden' }, () =>
      appError(
        'FORBIDDEN',
        { action: 'watermark:tamper-report' },
        {
          why: '仅允许上报归属当前会话主体的水印追踪码异常',
        },
      ),
    )
    .with({ kind: 'allowed' }, () => Effect.void)
    .exhaustive()

  let throttled = false
  if (Option.isSome(maybeRedis)) {
    const [dedupCount, userRateCount] = yield* Effect.all(
      [
        maybeRedis.value
          .incrWithExpire(
            buildWatermarkTamperDedupKey(actor.id, input.traceCode, input.reason),
            WATERMARK_TAMPER_DEDUP_TTL_SECONDS,
          )
          .pipe(Effect.catch(() => Effect.succeed(1))),
        maybeRedis.value
          .incrWithExpire(buildWatermarkTamperUserRateKey(actor.id), 60)
          .pipe(Effect.catch(() => Effect.succeed(1))),
      ],
      { concurrency: 2 },
    )
    throttled = match(evaluateTamperThrottle(dedupCount, userRateCount))
      .with({ kind: 'record' }, () => false)
      .with({ kind: 'throttled' }, () => true)
      .exhaustive()
  }

  if (!throttled) {
    const pagePath = normalizeWatermarkPagePath(input.pagePath)
    yield* audit.record('watermark_record', {
      action: 'watermark:tamper-report',
      resourceId: record!.id,
      afterSnapshot: {
        traceCode: input.traceCode,
        payloadId: record!.payloadId,
        pagePath,
        reason: input.reason,
        consecutiveCount: input.consecutiveCount,
        detail: sanitizeTamperDetail(input.detail),
      },
    })
  }

  return {
    accepted: true,
    throttled,
  } satisfies ReportWatermarkTamperOutput
})

/** 按追踪码、4 字节盲水印载荷 ID 或导出文件 SHA-256 反查完整泄漏溯源上下文 */
export const lookupWatermark = Effect.fn('watermarks.lookup')(function* (
  input: LookupWatermarkInput,
) {
  // 确保走已认证主体上下文，功能权限由契约 `watermark:read` 与中间件统一裁决
  yield* CurrentActor
  const query = resolveLookupQuery(input)
  if (!query) {
    return yield* appError('BAD_REQUEST', undefined, {
      why: '反查至少需要提供 traceCode、payloadId 或 fileSha256 之一',
    })
  }
  const row = yield* lookupWatermarkDetailRepo(query)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '水印追踪记录' })
  }
  return toWatermarkTraceDetail(row)
})

/** 分页查询水印签发与溯源记录列表（需 `watermark:read` 权限） */
export const listWatermarkRecords = Effect.fn('watermarks.list')(function* (
  input: ListWatermarkRecordsInput,
) {
  yield* CurrentActor
  const { rows, total } = yield* listWatermarkDetailsRepo(input)
  return buildOffsetPage({
    items: rows.map(toWatermarkTraceDetail),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

/**
 * 供 `exports` 切片复用的内部服务：在发起异步导出事务内签发统一追踪码。
 * 遵循六边形边界，外部切片仅通过 Service 协作，严禁直连 `watermarks/repo.ts`。
 */
export const issueExportWatermarkRecord = Effect.fn('watermarks.issueForExport')(
  function* (params: {
    readonly userId: string
    readonly departmentId: string | null
    readonly jobType: string
  }) {
    const reqCtx = yield* CurrentRequestContext
    const inserted = yield* insertWatermarkRecordRepo({
      traceCode: generateTraceCode(),
      scene: 'export',
      userId: params.userId,
      departmentId: params.departmentId,
      pagePath: buildExportWatermarkPagePath(params.jobType),
      sessionId: reqCtx?.sessionId ?? null,
      traceId: reqCtx?.traceId ?? 'system',
      ipAddress: reqCtx?.ipAddress ?? null,
      userAgent: reqCtx?.userAgent ?? null,
    })
    return {
      id: inserted.id,
      traceCode: inserted.traceCode,
      payloadId: inserted.payloadId,
      issuedAt: inserted.issuedAt,
    }
  },
)

/** 供 `exports` 切片复用的内部服务：导出文件生成后回填文件 SHA-256 指纹 */
export const attachExportWatermarkFileHash = Effect.fn('watermarks.attachExportHash')(function* (
  watermarkRecordId: string,
  fileSha256: string,
) {
  return yield* attachWatermarkFileSha256Repo(watermarkRecordId, fileSha256)
})
