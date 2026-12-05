import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  EntityCreatedAtSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  compareIsoDateTimes,
} from '#core/primitives'
import { WatermarkSceneSchema, WatermarkTamperReasonSchema } from '#enums'

/** 水印短追踪码格式：固定前缀 WM- + 8 位 Crockford Base32 字符（不含 0/O/1/I/L 易混淆字符） */
export const WATERMARK_TRACE_CODE_PATTERN = /^WM-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/

export const WatermarkTraceCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(WATERMARK_TRACE_CODE_PATTERN, '追踪码格式须为 WM- 加 8 位有效编码字符')
  .meta({ description: '服务端签发的水印短追踪码（不含任何 PII）' })

/** 4 字节无符号整数盲水印载荷 ID（正整数 1..2,147,483,647，大端 4 字节兼容无符号 u32） */
export const WatermarkPayloadIdSchema = z
  .int()
  .min(1)
  .max(2_147_483_647)
  .meta({ description: '4 字节短盲水印载荷整数 ID' })

export const WatermarkFileSha256Schema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{64}$/, '文件 SHA-256 须为 64 位小写十六进制字符串')
  .meta({ description: '导出文件 SHA-256 摘要' })

export const WatermarkPagePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((value) => value.startsWith('/') || value.startsWith('export:'), {
    message: '页面或场景标识必须以 "/" 或 "export:" 开头',
  })
  .meta({ description: '页面路径或业务场景标识（如 /example 或 export:dicts）' })

/** 服务端 WASM 预渲染的 256×256 暗水印图块（前端零密钥平铺） */
export const BlindWatermarkTileSchema = z.object({
  tilePx: z.int().min(64).max(1024).meta({ description: '平铺图块边长（CSS 像素）' }),
  lightPngDataUrl: NonEmptyStringSchema.meta({
    description: '浅色主题原图 PNG Data URL（配合 mix-blend-mode: multiply）',
  }),
  darkPngDataUrl: NonEmptyStringSchema.nullable().meta({
    description:
      '深色主题反色 PNG Data URL（配合 mix-blend-mode: screen；若深色模式未启用则为 null）',
  }),
})
export type BlindWatermarkTile = z.infer<typeof BlindWatermarkTileSchema>

export const IssueWatermarkInputSchema = z.object({
  pagePath: WatermarkPagePathSchema,
})
export type IssueWatermarkInput = z.infer<typeof IssueWatermarkInputSchema>

export const IssueWatermarkOutputSchema = z.object({
  traceCode: WatermarkTraceCodeSchema,
  payloadId: WatermarkPayloadIdSchema,
  issuedAt: IsoDateTimeSchema.meta({ description: '追踪码签发时间（UTC ISO 8601）' }),
  blindTile: BlindWatermarkTileSchema.nullable().meta({
    description: '服务端签发的暗水印图块（未配置密钥或未启用时为 null）',
  }),
})
export type IssueWatermarkOutput = z.infer<typeof IssueWatermarkOutputSchema>

export const ReportWatermarkTamperInputSchema = z.object({
  traceCode: WatermarkTraceCodeSchema,
  pagePath: WatermarkPagePathSchema,
  reason: WatermarkTamperReasonSchema,
  consecutiveCount: z.int().min(1).max(1_000).meta({ description: '连续检测到篡改的次数' }),
  detail: z
    .record(z.string().max(64), z.union([z.string().max(256), z.number(), z.boolean(), z.null()]))
    .optional()
    .meta({ description: '前端检测到的受限诊断摘要（如异常属性或覆盖率）' }),
})
export type ReportWatermarkTamperInput = z.infer<typeof ReportWatermarkTamperInputSchema>

export const ReportWatermarkTamperOutputSchema = z.object({
  accepted: z.boolean().meta({ description: '上报是否已被服务端受理' }),
  throttled: z.boolean().meta({ description: '是否因防刷限频跳过审计落库' }),
})
export type ReportWatermarkTamperOutput = z.infer<typeof ReportWatermarkTamperOutputSchema>

export const WatermarkRecordSchema = z.object({
  id: EntityIdSchema,
  payloadId: WatermarkPayloadIdSchema,
  traceCode: WatermarkTraceCodeSchema,
  scene: WatermarkSceneSchema,
  userId: UuidSchema.nullable().meta({ description: '签发关联的用户 ID' }),
  departmentId: UuidSchema.nullable().meta({ description: '签发时的所属部门 ID' }),
  pagePath: WatermarkPagePathSchema,
  sessionId: z.string().max(128).nullable().meta({ description: '签发时的认证会话 ID' }),
  traceId: NonEmptyStringSchema.max(128).meta({ description: '签发请求的全链路追踪 ID' }),
  ipAddress: z.string().max(128).nullable().meta({ description: '签发时的客户端 IP 地址' }),
  userAgent: z.string().max(512).nullable().meta({ description: '签发时的客户端 User-Agent' }),
  fileSha256: WatermarkFileSha256Schema.nullable().meta({
    description: '关联导出文件的 SHA-256 摘要',
  }),
  issuedAt: IsoDateTimeSchema.meta({ description: '签发时间（UTC）' }),
  createdAt: EntityCreatedAtSchema,
})
export type WatermarkRecord = z.infer<typeof WatermarkRecordSchema>

export const WatermarkTraceDetailSchema = WatermarkRecordSchema.extend({
  exportJobId: UuidSchema.nullable().meta({ description: '关联的异步导出任务 ID' }),
  userName: z
    .string()
    .max(100)
    .nullable()
    .meta({ description: '反查得到的用户姓名（仅审计端可见）' }),
  username: z
    .string()
    .max(100)
    .nullable()
    .meta({ description: '反查得到的登录账号（仅审计端可见）' }),
  userEmail: z
    .string()
    .max(254)
    .nullable()
    .meta({ description: '反查得到的用户邮箱（仅审计端可见）' }),
  departmentName: z
    .string()
    .max(100)
    .nullable()
    .meta({ description: '反查得到的部门名称（仅审计端可见）' }),
})
export type WatermarkTraceDetail = z.infer<typeof WatermarkTraceDetailSchema>

export const LookupWatermarkInputSchema = z
  .object({
    traceCode: WatermarkTraceCodeSchema.optional(),
    payloadId: WatermarkPayloadIdSchema.optional(),
    fileSha256: WatermarkFileSha256Schema.optional(),
  })
  .refine(
    (input) =>
      input.traceCode !== undefined ||
      input.payloadId !== undefined ||
      input.fileSha256 !== undefined,
    { message: '反查至少需要提供 traceCode、payloadId 或 fileSha256 之一' },
  )
export type LookupWatermarkInput = z.infer<typeof LookupWatermarkInputSchema>

export const WATERMARK_SORT_BY = ['issuedAt', 'payloadId', 'scene'] as const

export const ListWatermarkRecordsInputSchema = createOffsetQuerySchema(WATERMARK_SORT_BY, {
  sortBy: 'issuedAt',
  sortOrder: 'desc',
})
  .extend({
    scene: WatermarkSceneSchema.optional().meta({ description: '按水印场景筛选（page / export）' }),
    userId: UuidSchema.optional().meta({ description: '按签发用户 ID 筛选' }),
    traceCode: z.string().trim().max(32).optional().meta({ description: '按追踪码精确或前缀筛选' }),
    startAt: IsoDateTimeSchema.optional().meta({ description: '签发起始时间（含，UTC）' }),
    endAt: IsoDateTimeSchema.optional().meta({ description: '签发结束时间（不含，UTC）' }),
  })
  .refine(
    (query) => {
      if (query.startAt === undefined || query.endAt === undefined) {
        return true
      }
      return compareIsoDateTimes(query.startAt, query.endAt) < 0
    },
    { message: '水印记录时间区间必须满足 startAt 严格早于 endAt', path: ['startAt'] },
  )
export type ListWatermarkRecordsInput = z.infer<typeof ListWatermarkRecordsInputSchema>

export const ListWatermarkRecordsOutputSchema = createOffsetPageSchema(WatermarkTraceDetailSchema)
export type ListWatermarkRecordsOutput = z.infer<typeof ListWatermarkRecordsOutputSchema>
