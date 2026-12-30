import * as BigDecimal from 'effect/BigDecimal'
import { z } from 'zod'

/**
 * 纯 JSON Zod v4 基础原语与辅助函数。
 *
 * 契约纯度红线：
 * - 此处所有 Schema 仅描述可安全 JSON 序列化的传输层数据。
 * - 严禁 `.transform()` 为 `Date`、`Temporal`、`BigInt` 或类实例。
 */

export const UuidSchema = z.uuid().toLowerCase()
export type Uuid = z.infer<typeof UuidSchema>

export const UuidV7Schema = z.uuidv7().toLowerCase()
export type UuidV7 = z.infer<typeof UuidV7Schema>

/**
 * 以整型最小货币单位（分）表示的金额，限定在 JS 安全整数范围内以保证 JSON 精确传输。
 */
export const CentsSchema = z.int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)
export type Cents = z.infer<typeof CentsSchema>

export const NonNegativeCentsSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER)
export type NonNegativeCents = z.infer<typeof NonNegativeCentsSchema>

export const PositiveCentsSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER)
export type PositiveCents = z.infer<typeof PositiveCentsSchema>

const DECIMAL_AMOUNT_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/
const NON_NEGATIVE_DECIMAL_AMOUNT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/
const NUMERIC_18_6_PATTERN = /^-?(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/
const NON_NEGATIVE_NUMERIC_18_6_PATTERN = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/
const BIGINT_STRING_PATTERN = /^-?(?:0|[1-9]\d*)$/
const UNSIGNED_BIGINT_STRING_PATTERN = /^(?:0|[1-9]\d*)$/

const INT64_MIN = -9_223_372_036_854_775_808n
const INT64_MAX = 9_223_372_036_854_775_807n
const UINT64_MAX = 18_446_744_073_709_551_615n

/**
 * 精确十进制金额字符串（最多 2 位小数），避免跨 JSON 边界的 IEEE-754 浮点精度漂移。
 */
export const DecimalAmountSchema = z
  .string()
  .max(24)
  .regex(DECIMAL_AMOUNT_PATTERN, '请输入最多包含 2 位小数的合法金额字符串')
export type DecimalAmount = z.infer<typeof DecimalAmountSchema>

export const NonNegativeDecimalAmountSchema = z
  .string()
  .max(24)
  .regex(NON_NEGATIVE_DECIMAL_AMOUNT_PATTERN, '请输入最多包含 2 位小数的非负金额字符串')
export type NonNegativeDecimalAmount = z.infer<typeof NonNegativeDecimalAmountSchema>

/**
 * 高精度十进制字符串，精确对齐 PostgreSQL `numeric(18, 6)`（最多 12 位整数 + 6 位小数）。
 */
export const NumericDecimalSchema = z
  .string()
  .max(24)
  .regex(NUMERIC_18_6_PATTERN, '请输入符合 numeric(18, 6) 精度的十进制字符串')
export type NumericDecimal = z.infer<typeof NumericDecimalSchema>

export const NonNegativeNumericDecimalSchema = z
  .string()
  .max(24)
  .regex(NON_NEGATIVE_NUMERIC_18_6_PATTERN, '请输入符合 numeric(18, 6) 精度的非负十进制字符串')
export type NonNegativeNumericDecimal = z.infer<typeof NonNegativeNumericDecimalSchema>

/**
 * 大整数（PG `bigint` / int64 / 雪花 ID）的十进制字符串表示，避免 JS 浮点截断并精确校验 int64 范围。
 */
export const BigIntStringSchema = z
  .string()
  .max(20)
  .regex(BIGINT_STRING_PATTERN, '请输入合法的十进制大整数字符串')
  .refine(
    (v) => {
      try {
        const parsed = BigInt(v)
        return parsed >= INT64_MIN && parsed <= INT64_MAX
      } catch {
        return false
      }
    },
    { message: '大整数超出有符号 64 位整数（PG bigint）范围' },
  )
export type BigIntString = z.infer<typeof BigIntStringSchema>

export const UnsignedBigIntStringSchema = z
  .string()
  .max(20)
  .regex(UNSIGNED_BIGINT_STRING_PATTERN, '请输入合法的非负十进制大整数字符串')
  .refine(
    (v) => {
      try {
        const parsed = BigInt(v)
        return parsed >= 0n && parsed <= UINT64_MAX
      } catch {
        return false
      }
    },
    { message: '非负大整数超出无符号 64 位整数范围' },
  )
export type UnsignedBigIntString = z.infer<typeof UnsignedBigIntStringSchema>

/**
 * 将整型“分”转换为固定 2 位小数的十进制字符串（例如 `1050` -> `"10.50"`，`-5` -> `"-0.05"`）。
 */
export function centsToDecimal(cents: number): DecimalAmount {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError('金额（分）必须为安全整数')
  }
  const [whole, fraction = ''] = BigDecimal.format(BigDecimal.make(BigInt(cents), 2)).split('.')
  return `${whole}.${fraction.padEnd(2, '0')}`
}

/**
 * 在不引入浮点运算的前提下，将最多 2 位小数的金额字符串解析为整型“分”。
 */
export function decimalToCents(decimal: string): Cents {
  if (!DECIMAL_AMOUNT_PATTERN.test(decimal)) {
    throw new RangeError(`非法的十进制金额字符串："${decimal}"`)
  }
  // 格式已限制为最多两位小数，调整到分只会补零。
  const cents = BigDecimal.scale(BigDecimal.fromStringUnsafe(decimal), 2).value
  if (cents < Number.MIN_SAFE_INTEGER || cents > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`金额超出安全整数（分）范围："${decimal}"`)
  }
  return Number(cents)
}

/**
 * 带显式时区偏移（`Z` 或 `±HH:MM`）的 ISO-8601 时间戳字符串。
 * 传输层保持纯字符串，小数秒最多 9 位，与 `Temporal.Instant` 精度一致。
 */
export const IsoDateTimeSchema = z.iso
  .datetime({ offset: true, abort: true })
  .regex(/^(?!.*\.\d{10})/, { error: '时间戳的小数秒最多支持 9 位', abort: true })
  .meta({ format: 'date-time' })
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>

// 旧浏览器的 Date 只保留毫秒。让它换算整秒的时区，再加回契约中的小数秒。
function browserEpochNanoseconds(iso: IsoDateTime): bigint {
  const offset = iso.endsWith('Z') ? 'Z' : iso.slice(-6)
  const wholeSecondMs = Date.parse(iso.slice(0, 19) + offset)
  const fraction = iso.slice(20, -offset.length)
  return BigInt(wholeSecondMs) * 1_000_000n + BigInt(fraction.padEnd(9, '0'))
}

/** 按实际时刻比较已通过 ISO 时间戳契约的字符串，保留纳秒精度。 */
export function compareIsoDateTimes(left: IsoDateTime, right: IsoDateTime): number {
  if (typeof Temporal !== 'undefined') {
    return Temporal.Instant.compare(left, right)
  }
  return Math.sign(Number(browserEpochNanoseconds(left) - browserEpochNanoseconds(right)))
}

/**
 * ISO-8601 日历日期字符串（`YYYY-MM-DD`）。
 */
export const IsoDateSchema = z.iso.date()
export type IsoDate = z.infer<typeof IsoDateSchema>

/**
 * 左闭右开时间戳区间 `[start, end)`；同时提供起止时间时严格要求 `start < end`。
 */
export const IsoDateTimeRangeSchema = z
  .object({
    start: IsoDateTimeSchema.optional(),
    end: IsoDateTimeSchema.optional(),
  })
  .refine(
    (range) => {
      if (range.start === undefined || range.end === undefined) {
        return true
      }
      return compareIsoDateTimes(range.start, range.end) < 0
    },
    { message: '时间区间必须满足左闭右开 [start, end) 且 start 严格早于 end' },
  )
export type IsoDateTimeRange = z.infer<typeof IsoDateTimeRangeSchema>

/**
 * 左闭右开日期区间 `[start, end)`；同时提供起止日期时严格要求 `start < end`。
 */
export const IsoDateRangeSchema = z
  .object({
    start: IsoDateSchema.optional(),
    end: IsoDateSchema.optional(),
  })
  .refine(
    (range) => {
      if (range.start === undefined || range.end === undefined) {
        return true
      }
      return range.start < range.end
    },
    { message: '日期区间必须满足左闭右开 [start, end) 且 start 严格早于 end' },
  )
export type IsoDateRange = z.infer<typeof IsoDateRangeSchema>

/** 实体主键：PostgreSQL 18 原生 UUIDv7 字符串，供各领域主实体 Schema 复用。 */
export const EntityIdSchema = UuidSchema.meta({
  description: '主键（PostgreSQL 18 原生 UUIDv7）',
})

/** 实体创建时间（UTC ISO-8601 字符串）。 */
export const EntityCreatedAtSchema = IsoDateTimeSchema.meta({ description: '创建时间（UTC）' })

/** 实体最后更新时间（UTC ISO-8601 字符串）。 */
export const EntityUpdatedAtSchema = IsoDateTimeSchema.meta({
  description: '最后更新时间（UTC）',
})

/** 主实体公共基础字段集合（id + createdAt + updatedAt），可直接展开进 `z.object({...})`。 */
export const entityBaseFields = {
  id: EntityIdSchema,
  createdAt: EntityCreatedAtSchema,
  updatedAt: EntityUpdatedAtSchema,
} as const

export const presignedDownloadFields = {
  downloadUrl: z.url().meta({ description: '短有效期预签名下载 URL' }),
  expiresAt: IsoDateTimeSchema.meta({ description: '预签名 URL 过期时间（UTC）' }),
} as const

/**
 * 标准化邮箱地址（先去首尾空白并转小写，再做格式校验）。
 */
export const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email())
export type Email = z.infer<typeof EmailSchema>

const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/

/**
 * 标准化用户名（去空白、小写、3-32 位、首尾为字母或数字，中间允许 `.` / `_` / `-`）。
 */
export const UsernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(32)
  .regex(
    USERNAME_PATTERN,
    '用户名须为 3-32 位小写字母或数字，首尾不能为符号，仅允许包含 "."、"_" 或 "-"',
  )
export type Username = z.infer<typeof UsernameSchema>

export const TrimmedStringSchema = z.string().trim()
export const NonEmptyStringSchema = z.string().trim().min(1)

// 仅用于新设密码。登录、绑定和复验仍接受原凭据，不能把旧用户挡在改密流程之外。
const blockedPasswords = new Set([
  'passwordpassword',
  'password123456789',
  'password12345678',
  'password1234567',
  '123456789abcdef',
  'qwertyuiopasdfghjkl',
  'qwertyuiop1234567890',
  'iloveyouiloveyou',
  'correcthorsebatterystaple',
  'correct horse battery staple',
  'verlumaadmin!2026',
  'verlumamember!2026',
  'verlumademo!2026',
  'examplepass!2026',
])
const sequences = [
  '0123456789',
  '1234567890',
  'abcdefghijklmnopqrstuvwxyz',
  'qwertyuiopasdfghjklzxcvbnm',
  '123456',
  '123456789',
  'qwerty',
]

export const PasswordSchema = z
  .string()
  .min(15, '密码长度不少于 15 位')
  .max(128, '密码长度不超过 128 位')
  .superRefine((value, ctx) => {
    if (value.length < 15 || value.length > 128) {
      return
    }
    // Better Auth 使用 NFKC。保留首尾空格，避免兼容字符折叠后绕过最短长度或阻断清单。
    const normalized = value.normalize('NFKC')
    if (Array.from(value).length < 15 || Array.from(normalized).length < 15) {
      ctx.addIssue({
        code: 'too_small',
        minimum: 15,
        inclusive: true,
        origin: 'string',
        message: '密码长度不少于 15 位',
      })
      return
    }
    const key = normalized.toLowerCase()
    if (
      !value.isWellFormed() ||
      blockedPasswords.has(key) ||
      new Set(key).size === 1 ||
      sequences.some((pattern) =>
        pattern.repeat(Math.ceil(key.length / pattern.length)).startsWith(key),
      )
    ) {
      ctx.addIssue({ code: 'custom', message: '请避开常见、公开示例或已泄露的密码' })
    }
  })
  .meta({ description: '新设登录密码（15~128 位）' })
export type Password = z.infer<typeof PasswordSchema>

const CODE_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/

/**
 * 字典编码、系统参数键等业务标识键。
 */
export const CodeKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(CODE_KEY_PATTERN, '编码须以字母或数字开头，仅允许包含字母、数字、"."、"_"、":" 或 "-"')
export type CodeKey = z.infer<typeof CodeKeySchema>

/**
 * 详情 DTO 按需挂载的行级允许动作列表（`_allowedActions`）。
 */
export const AllowedActionsSchema = z.array(z.string())
export type AllowedActions = z.infer<typeof AllowedActionsSchema>

/**
 * 标准删除操作返回结构，全站资源 `remove` 路由统一复用，确保对接方返回体一致。
 */
export const DeleteResultSchema = z.object({
  id: UuidSchema.meta({ description: '已删除记录 ID' }),
  deleted: z.literal(true).meta({ description: '删除确认标记' }),
})
export type DeleteResult = z.infer<typeof DeleteResultSchema>

/**
 * 转义 PostgreSQL `LIKE` / `ILIKE` 通配符（`\`、`%`、`_`），确保关键词按字面量匹配。
 */
export function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function carryMeta<TSchema extends z.ZodType>(from: z.ZodType, to: TSchema): TSchema {
  const meta = from.meta()
  return meta ? (to.meta(meta) as TSchema) : to
}

/**
 * 可空字段辅助：包装 `.nullable()` 并透传内层 `.meta()`（如中文描述），
 * 确保 `extractSchemaComments` 与 OpenAPI 属性顶层 description 不丢失。
 */
export function nullableField<TSchema extends z.ZodType>(schema: TSchema): z.ZodNullable<TSchema> {
  return carryMeta(schema, schema.nullable())
}

/**
 * 非可空列的 PATCH 字段辅助（自动透传内层 `.meta()`）：
 * - `undefined`（未传）：保持原值不变
 * - `<value>`：更新为新值
 */
export function patchField<TSchema extends z.ZodType>(schema: TSchema) {
  // Zod 的 optional 会透传内层默认值。先隔离默认行为，再由最外层处理缺省输入。
  return carryMeta(schema, schema.nonoptional().optional())
}

/**
 * 可空列的 PATCH 字段辅助（自动透传内层 `.meta()`）：
 * - `undefined`（未传）：保持原值不变
 * - `null`：显式清空为 SQL NULL
 * - `<value>`：更新为新值
 */
export function nullablePatchField<TSchema extends z.ZodType>(schema: TSchema) {
  return carryMeta(schema, schema.nullable().nonoptional().optional())
}

/**
 * 判断 PATCH 入参是否至少传入了字段白名单中的一项（显式 `null` 视为有效变更）。
 * 与 `pickProvidedPatch` 共用同一份 `*_PATCH_FIELDS` 白名单，规避契约校验与 repo 载荷两处手抄。
 */
export function hasProvidedField<T extends object, K extends keyof T>(
  source: T,
  fields: readonly K[],
): boolean {
  return fields.some((field) => source[field] !== undefined)
}

/**
 * 剔除值为 `undefined` 的键并保留显式 `null`，用于直接组装 Drizzle 局部更新载荷。
 * 传入 `fields` 时只挑这些键（PATCH 白名单），`id` 等非列字段因此不会混入 SET 子句。
 */
export function pickProvidedPatch<
  T extends object,
  const K extends readonly (keyof T)[] = readonly (keyof T)[],
>(source: T, fields?: K): { [P in K[number]]?: Exclude<T[P], undefined> } {
  const selected = fields ?? (Object.keys(source) as (keyof T)[])
  const result: Record<string, unknown> = {}
  for (const key of selected) {
    const value = source[key]
    if (value !== undefined) {
      result[key as string] = value
    }
  }
  return result as { [P in K[number]]?: Exclude<T[P], undefined> }
}
