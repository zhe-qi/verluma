import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  nullableField,
} from '#core/primitives'
import {
  ResourceDownloadDispositionSchema,
  ResourceUploadStatusSchema,
  ResourceVisibilitySchema,
} from '#enums'

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i

export const MimeTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(128)
  .regex(MIME_TYPE_PATTERN, '请输入合法的 MIME 类型（例如 image/png、application/pdf）')

export const Sha256HexSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(SHA256_HEX_PATTERN, '请输入 64 位小写十六进制 SHA-256 摘要')

const resourceFields = {
  objectKey: NonEmptyStringSchema.max(512).meta({ description: '服务端随机生成的对象存储 Key' }),
  originalName: NonEmptyStringSchema.max(255).meta({ description: '原始展示文件名' }),
  mimeType: MimeTypeSchema.meta({ description: '文件 MIME 类型' }),
  sizeBytes: z.int().meta({ description: '文件大小（字节）' }),
  visibility: ResourceVisibilitySchema.meta({ description: '访问可见性（private / public）' }),
  status: ResourceUploadStatusSchema.meta({ description: '上传确认状态（pending / uploaded）' }),
  checksumSha256: Sha256HexSchema.meta({ description: '文件 SHA-256 校验摘要' }),
} as const

/**
 * S3 兼容对象存储文件资源记录。
 * `objectKey` 一律由服务端随机生成，严禁信任客户端文件名作为存储路径。
 */
export const ResourceSchema = z.object({
  ...entityBaseFields,
  ...resourceFields,
  sizeBytes: resourceFields.sizeBytes.min(0),
  checksumSha256: nullableField(resourceFields.checksumSha256),
})
export type Resource = z.infer<typeof ResourceSchema>

export const RESOURCE_SORT_BY = ['createdAt', 'updatedAt', 'sizeBytes', 'originalName'] as const

export const ListResourcesInputSchema = createOffsetQuerySchema(RESOURCE_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  visibility: ResourceVisibilitySchema.optional().meta({ description: '按访问可见性筛选' }),
  status: ResourceUploadStatusSchema.optional().meta({ description: '按上传状态筛选' }),
  mimeTypePrefix: z
    .string()
    .trim()
    .toLowerCase()
    .max(64)
    .optional()
    .meta({ description: '按 MIME 类型前缀筛选' }),
})
export type ListResourcesInput = z.infer<typeof ListResourcesInputSchema>

export const ListResourcesOutputSchema = createOffsetPageSchema(
  ResourceSchema.extend({
    managedByModule: z.boolean().meta({ description: '是否由所属业务管理，禁止在资源列表删除' }),
  }),
)
export type ListResourcesOutput = z.infer<typeof ListResourcesOutputSchema>

export const ResourceIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '资源 ID' }),
})

/**
 * 申请短有效期 S3 直传预签名 URL。
 * 服务端强制锁死 `Content-Type` 与 `Content-Length-Range`，并生成随机对象 Key。
 */
export const PresignUploadInputSchema = z.object({
  originalName: resourceFields.originalName,
  mimeType: resourceFields.mimeType,
  sizeBytes: resourceFields.sizeBytes.min(1),
  visibility: resourceFields.visibility.default('private'),
  checksumSha256: resourceFields.checksumSha256.optional(),
})
export type PresignUploadInput = z.infer<typeof PresignUploadInputSchema>

export const PresignUploadOutputSchema = z.object({
  resourceId: UuidSchema.meta({ description: '资源 ID' }),
  objectKey: resourceFields.objectKey,
  uploadUrl: z.url().meta({ description: '短有效期预签名直传 URL' }),
  method: z.enum(['PUT', 'POST']).meta({ description: '直传 HTTP 方法' }),
  headers: z.record(z.string(), z.string()).meta({ description: '直传时需携带的请求头' }),
  minSizeBytes: z.int().min(1).meta({ description: '允许上传的最小字节数' }),
  maxSizeBytes: z.int().min(1).meta({ description: '允许上传的最大字节数' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type PresignUploadOutput = z.infer<typeof PresignUploadOutputSchema>

/**
 * 确认客户端直传完成，将资源状态从 `pending` 原子跃迁至 `uploaded`。
 */
export const ConfirmUploadInputSchema = z.object({
  id: UuidSchema.meta({ description: '资源 ID' }),
  etag: NonEmptyStringSchema.max(128).optional().meta({ description: '对象存储返回的 ETag' }),
})
export type ConfirmUploadInput = z.infer<typeof ConfirmUploadInputSchema>

/** 管理端确认成功后，仅能读取该文件的操作者可获得完整详情。 */
export const AdminConfirmUploadOutputSchema = z.union([
  ResourceSchema,
  ResourceIdInputSchema.strict(),
])

/**
 * 申请短有效期 S3 私有桶预签名下载 URL。
 */
export const PresignDownloadInputSchema = z.object({
  id: UuidSchema.meta({ description: '资源 ID' }),
  disposition: ResourceDownloadDispositionSchema.default('attachment').meta({
    description: '下载响应头类型（inline / attachment）',
  }),
})
export type PresignDownloadInput = z.infer<typeof PresignDownloadInputSchema>

export const PresignDownloadOutputSchema = z.object({
  resourceId: UuidSchema.meta({ description: '资源 ID' }),
  downloadUrl: z.url().meta({ description: '短有效期预签名下载 URL' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
})
export type PresignDownloadOutput = z.infer<typeof PresignDownloadOutputSchema>
