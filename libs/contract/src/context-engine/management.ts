import { z } from 'zod'

import {
  BigIntStringSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
} from '#core/primitives'

import { ContextFileFormatSchema, ContextFileInputSchema } from './source.ts'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const bytes = z
  .int()
  .positive()
  .max(16 * 1024 * 1024)
export const contextPartBytes = 512 * 1024
export const contextPartsUnavailable = '暂存分片已过期或摘要不符，请重新上传'
const upload = ContextFileInputSchema.pick({ documentId: true, requestKey: true }).extend({
  size: bytes,
  sha256: digest,
})
export const ContextFilePartSchema = upload
  .extend({
    index: z.int().min(0).max(31),
    base64: ContextFileInputSchema.shape.base64,
  })
  .refine((part) => {
    const rest = part.size - part.index * contextPartBytes
    const length =
      (part.base64.length * 3) / 4 -
      (part.base64.endsWith('==') ? 2 : part.base64.endsWith('=') ? 1 : 0)
    return rest > 0 && length === Math.min(contextPartBytes, rest)
  }, '原件分片序号或字节数不符')
export type ContextFilePart = z.infer<typeof ContextFilePartSchema>
export const ContextFilePartReceiptSchema = z.strictObject({ index: z.int().nonnegative() })

export const ContextValidityFields = {
  validFrom: IsoDateTimeSchema.optional(),
  validTo: IsoDateTimeSchema.optional(),
}
export const ContextUploadSchema = z.union([
  ContextFileInputSchema.extend(ContextValidityFields),
  upload.extend({
    ...ContextValidityFields,
    format: ContextFileFormatSchema,
    title: ContextFileInputSchema.shape.title,
  }),
])
export type ContextUpload = z.infer<typeof ContextUploadSchema>
export const ContextRebuildSchema = z.strictObject({
  documentId: UuidSchema,
  requestKey: UuidSchema,
  buildId: UuidSchema.meta({ description: '要重新构建的历史版本，不重新解析或改写原件' }),
  expectedBuildId: UuidSchema.meta({ description: '提交时所见的最新请求，防止覆盖并发换版' }),
})
export type ContextRebuild = z.infer<typeof ContextRebuildSchema>

const ids = z
  .array(UuidSchema)
  .max(100)
  .refine((values) => new Set(values).size === values.length, '受众重复')
const restriction = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('roles'), ids }),
  z.strictObject({ mode: z.literal('departments'), ids }),
])
const collection = z.union([z.strictObject({ mode: z.literal('all') }), restriction])
const document = z.union([z.strictObject({ mode: z.literal('inherit') }), restriction])
const target = { documentId: UuidSchema, expected: digest }
export const ContextAudienceSchema = z.discriminatedUnion('level', [
  z.strictObject({ ...target, level: z.literal('collection'), audience: collection }),
  z.strictObject({ ...target, level: z.literal('document'), audience: document }),
])
export type ContextAudience = z.infer<typeof ContextAudienceSchema>
export const ContextAudiencesSchema = z.strictObject({ collection, document, version: digest })
export type ContextAudiences = z.infer<typeof ContextAudiencesSchema>

const limit = z.int().min(1).max(50)
export const ContextCatalogInputSchema = z.strictObject({
  keyword: NonEmptyStringSchema.max(200)
    .refine((value) => value.isWellFormed() && !value.includes('\0'), '关键词含无效字符')
    .optional()
    .meta({ description: '在可见标题与集合名中按字面包含匹配，不区分大小写' }),
  after: UuidSchema.optional(),
  limit,
  collectionId: UuidSchema.optional(),
})
export type ContextCatalogInput = z.infer<typeof ContextCatalogInputSchema>
export const ContextCatalogSchema = z.strictObject({
  formats: z.array(ContextFileFormatSchema),
  rows: z.array(
    z.strictObject({
      documentId: UuidSchema,
      collectionId: UuidSchema,
      collectionName: z.string().nullable(),
      enabled: z.boolean(),
      latestBuildId: UuidSchema.nullable(),
      activeBuildId: UuidSchema.nullable(),
      title: z.string().nullable(),
      state: z.enum(['empty', 'building', 'failed', 'active', 'inactive', 'withdrawn', 'expired']),
    }),
  ),
  next: UuidSchema.optional().meta({
    description: '续查时沿用原搜索条件。搜索按批处理，空结果带游标时仍有未扫描文档。',
  }),
})
export type ContextCatalog = z.infer<typeof ContextCatalogSchema>
export const ContextVersionsInputSchema = z.strictObject({
  documentId: UuidSchema,
  before: BigIntStringSchema.optional(),
  limit,
})
export type ContextVersionsInput = z.infer<typeof ContextVersionsInputSchema>
export const ContextVersionsSchema = z.strictObject({
  documentId: UuidSchema,
  latestBuildId: UuidSchema.nullable(),
  audiences: ContextAudiencesSchema.optional(),
  rows: z.array(
    z.strictObject({
      buildId: UuidSchema,
      revisionId: UuidSchema,
      revisionNo: BigIntStringSchema,
      publishSeq: BigIntStringSchema,
      parser: z.string(),
      splitter: z.string(),
      recordedAt: IsoDateTimeSchema,
      releasedAt: IsoDateTimeSchema.nullable(),
      validFrom: IsoDateTimeSchema.nullable(),
      validTo: IsoDateTimeSchema.nullable(),
      revoked: z.boolean(),
      active: z.boolean(),
      eligible: z.boolean(),
      latest: z.boolean(),
      parse: z.enum(['pending', 'running', 'retryable', 'failed', 'done']),
      index: z.enum(['pending', 'running', 'retryable', 'failed', 'done']),
    }),
  ),
  next: BigIntStringSchema.optional(),
})
export type ContextVersions = z.infer<typeof ContextVersionsSchema>
