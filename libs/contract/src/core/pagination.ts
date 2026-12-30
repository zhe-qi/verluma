import { z } from 'zod'

import { RecordStatusSchema, SortOrderSchema, type SortOrder } from '#enums'

import { UuidSchema } from './primitives.ts'

export const DEFAULT_PAGE = 1
export const DEFAULT_PAGE_SIZE = 20
export const MAX_PAGE_SIZE = 100

/**
 * Offset 分页页码上界：`(MAX_PAGE - 1) * MAX_PAGE_SIZE` 远小于 `Number.MAX_SAFE_INTEGER`，
 * 从入口处杜绝 `page * pageSize` 计算出的 offset 溢出为不可精确保留的整数。
 */
export const MAX_PAGE = 1_000_000

export const DEFAULT_CURSOR_LIMIT = 20
export const MAX_CURSOR_LIMIT = 100

/** 游标字符串长度上限：编码端与解码端共用同一常量，保证编码产物一定可被解码。 */
export const MAX_CURSOR_LENGTH = 512

export const ListNavigationSearchSchema = z.strictObject({
  keyword: z.string().trim().max(100).optional(),
  status: RecordStatusSchema.optional(),
})

export const KeywordQuerySchema = z
  .string()
  .trim()
  .max(200)
  .optional()
  .meta({ description: '模糊搜索关键词' })

export function normalizeSearchKeyword(keyword: string | undefined) {
  return keyword?.trim() || undefined
}

export interface OffsetQueryDefaults<TSortBy extends string> {
  readonly sortBy?: TSortBy
  readonly sortOrder?: SortOrder
  readonly pageSize?: number
}

/**
 * 构造固定 Offset 分页查询 Schema：强制 `sortBy` 白名单，并将 `pageSize` 上限锁死在 `MAX_PAGE_SIZE`（100）。
 */
export function createOffsetQuerySchema<const TSortBy extends readonly [string, ...string[]]>(
  sortByWhitelist: TSortBy,
  defaults?: OffsetQueryDefaults<TSortBy[number]>,
) {
  const pageSize = z.int().min(1).max(MAX_PAGE_SIZE)
  const defaultPageSize = pageSize.parse(defaults?.pageSize ?? DEFAULT_PAGE_SIZE)
  const defaultSortOrder = defaults?.sortOrder ?? 'desc'
  const sortBySchema =
    defaults?.sortBy !== undefined
      ? z.enum(sortByWhitelist).default(defaults.sortBy)
      : z.enum(sortByWhitelist).optional()

  return z.object({
    page: z
      .int()
      .min(1)
      .max(MAX_PAGE)
      .default(DEFAULT_PAGE)
      .meta({ description: '当前页码（从 1 开始，上限 1000000）' }),
    pageSize: pageSize.default(defaultPageSize).meta({ description: '每页条数（上限 100）' }),
    sortBy: sortBySchema.meta({ description: '排序字段' }),
    sortOrder: SortOrderSchema.default(defaultSortOrder).meta({
      description: '排序方向（asc / desc）',
    }),
    keyword: KeywordQuerySchema,
  })
}

export const OffsetPaginationMetaSchema = z.object({
  page: z.int().min(1).max(MAX_PAGE).meta({ description: '当前页码' }),
  pageSize: z.int().min(1).max(MAX_PAGE_SIZE).meta({ description: '每页条数' }),
  total: z.int().min(0).meta({ description: '总记录数' }),
  totalPages: z.int().min(0).meta({ description: '总页数' }),
})
export type OffsetPaginationMeta = z.infer<typeof OffsetPaginationMetaSchema>

export function createOffsetPageSchema<TItem extends z.ZodType>(itemSchema: TItem) {
  return z.object({
    items: z.array(itemSchema).meta({ description: '当前页数据列表' }),
    pagination: OffsetPaginationMetaSchema.meta({ description: '分页元数据' }),
  })
}

export interface OffsetPage<TItem> {
  readonly items: TItem[]
  readonly pagination: OffsetPaginationMeta
}

export function buildOffsetPage<TItem>(params: {
  readonly items: TItem[]
  readonly total: number
  readonly page: number
  readonly pageSize: number
}): OffsetPage<TItem> {
  const totalPages = params.total === 0 ? 0 : Math.ceil(params.total / params.pageSize)
  return {
    items: params.items,
    pagination: {
      page: params.page,
      pageSize: params.pageSize,
      total: params.total,
      totalPages,
    },
  }
}

/**
 * 基于 `(sortByVal, id)` 组合键的游标载荷，通过主键 `id` 作为 tiebreaker 保证键集分页稳定无漏行。
 */
export const CursorSortValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])
export type CursorSortValue = z.infer<typeof CursorSortValueSchema>

export const CursorPayloadSchema = z.object({
  sortByVal: CursorSortValueSchema,
  id: UuidSchema,
})
export type CursorPayload = z.infer<typeof CursorPayloadSchema>

type Base64UrlUint8Array = Uint8Array & {
  toBase64(options: { readonly alphabet: 'base64url'; readonly omitPadding: boolean }): string
}

type Base64UrlDecodingConstructor = Uint8ArrayConstructor & {
  fromBase64(input: string, options: { readonly alphabet: 'base64url' }): Uint8Array
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/

function bytesToBase64Url(bytes: Uint8Array): string {
  return (bytes as Base64UrlUint8Array).toBase64({ alphabet: 'base64url', omitPadding: true })
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!BASE64URL_PATTERN.test(input) || input.length % 4 === 1) {
    return null
  }
  try {
    return (Uint8Array as Base64UrlDecodingConstructor).fromBase64(input, { alphabet: 'base64url' })
  } catch {
    return null
  }
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/**
 * 将 `(sortByVal, id)` 游标载荷编码为 URL 安全的 Base64URL 字符串（无 Node 专属依赖，浏览器与 Node 26 通用）。
 *
 * 编码后长度必须落在 `MAX_CURSOR_LENGTH` 以内，否则 `decodeCursor` 会将其判为畸形游标；
 * 因此这里对超长载荷显式抛错，确保任何成功返回的游标字符串都必然可被解码。
 */
export function encodeCursor(payload: CursorPayload): string {
  const validated = CursorPayloadSchema.parse(payload)
  const token = bytesToBase64Url(utf8Encoder.encode(JSON.stringify(validated)))
  if (token.length === 0 || token.length > MAX_CURSOR_LENGTH) {
    throw new RangeError(
      `游标载荷编码后长度 ${token.length} 超出 ${MAX_CURSOR_LENGTH} 字符上限，无法安全解码`,
    )
  }
  return token
}

/**
 * 将游标字符串解码为 `{ sortByVal, id }`；遇到畸形或被篡改游标时返回 `null` 而非抛出异常。
 */
export function decodeCursor(cursor: string): CursorPayload | null {
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) {
    return null
  }
  const bytes = base64UrlToBytes(cursor)
  if (!bytes) {
    return null
  }
  try {
    const json = utf8Decoder.decode(bytes)
    const parsed: unknown = JSON.parse(json)
    const result = CursorPayloadSchema.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export interface CursorQueryDefaults<TSortBy extends string> {
  readonly sortBy?: TSortBy
  readonly sortOrder?: SortOrder
  readonly limit?: number
}

/**
 * 构造游标分页查询 Schema：`limit <= 100` 且强制 `sortBy` 白名单。
 */
export function createCursorQuerySchema<const TSortBy extends readonly [string, ...string[]]>(
  sortByWhitelist: TSortBy,
  defaults?: CursorQueryDefaults<TSortBy[number]>,
) {
  const limit = z.int().min(1).max(MAX_CURSOR_LIMIT)
  const defaultLimit = limit.parse(defaults?.limit ?? DEFAULT_CURSOR_LIMIT)
  const defaultSortOrder = defaults?.sortOrder ?? 'desc'
  const sortBySchema =
    defaults?.sortBy !== undefined
      ? z.enum(sortByWhitelist).default(defaults.sortBy)
      : z.enum(sortByWhitelist).optional()

  return z.object({
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional().meta({ description: '下一页游标' }),
    limit: limit.default(defaultLimit).meta({ description: '单次拉取条数（上限 100）' }),
    sortBy: sortBySchema.meta({ description: '排序字段' }),
    sortOrder: SortOrderSchema.default(defaultSortOrder).meta({
      description: '排序方向（asc / desc）',
    }),
    keyword: KeywordQuerySchema,
  })
}

export function createCursorPageSchema<TItem extends z.ZodType>(itemSchema: TItem) {
  return z.object({
    items: z.array(itemSchema).meta({ description: '当前页数据列表' }),
    nextCursor: z.string().nullable().meta({ description: '下一页游标（无更多数据时为 NULL）' }),
    hasMore: z.boolean().meta({ description: '是否还有下一页数据' }),
  })
}

export interface CursorPage<TItem> {
  readonly items: TItem[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

/**
 * 基于 `limit + 1` 查询结果构建游标分页响应，取当前页末条记录生成 `(sortByVal, id)` 下一页游标。
 */
export function buildCursorPage<TItem>(
  rowsPlusOne: readonly TItem[],
  limit: number,
  toCursorPayload: (lastItem: TItem) => CursorPayload,
): CursorPage<TItem> {
  const hasMore = rowsPlusOne.length > limit
  const items = hasMore ? rowsPlusOne.slice(0, limit) : [...rowsPlusOne]
  const lastItem = items.at(-1)
  const nextCursor =
    hasMore && lastItem !== undefined ? encodeCursor(toCursorPayload(lastItem)) : null

  return {
    items,
    nextCursor,
    hasMore,
  }
}
