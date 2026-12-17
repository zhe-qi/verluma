import { type ErrorMapItem } from '@orpc/contract'
import { z } from 'zod'

/**
 * `ERROR_CATALOG` 允许映射的 8 个业务 HTTP 状态码。
 * 基础设施/传输层状态码（`304/413/502/503/504`）独立管理，避免与业务错误语义混杂。
 */
export const BUSINESS_HTTP_STATUS_CODES = [400, 401, 403, 404, 409, 422, 429, 500] as const
export type BusinessHttpStatus = (typeof BUSINESS_HTTP_STATUS_CODES)[number]

/**
 * 基础设施/网关层 HTTP 状态码清单。
 */
export const INFRA_HTTP_STATUS_CODES = [304, 413, 502, 503, 504] as const
export type InfraHttpStatus = (typeof INFRA_HTTP_STATUS_CODES)[number]

export interface InfraErrorDefinition {
  readonly status: InfraHttpStatus
  readonly message: string
}

export const INFRA_ERROR_CATALOG = {
  NOT_MODIFIED: {
    status: 304,
    message: '资源未发生变更',
  },
  PAYLOAD_TOO_LARGE: {
    status: 413,
    message: '请求体大小超出允许上限',
  },
  BAD_GATEWAY: {
    status: 502,
    message: '上游服务返回了无效响应',
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    message: '服务暂不可用，请稍后重试',
  },
  GATEWAY_TIMEOUT: {
    status: 504,
    message: '上游服务响应超时',
  },
} as const satisfies Record<string, InfraErrorDefinition>

export type InfraErrorCode = keyof typeof INFRA_ERROR_CATALOG

export interface BusinessErrorDefinition {
  readonly status: BusinessHttpStatus
  readonly message: string
  readonly params: readonly string[]
  /** 后台任务/工作流遇到本错误码时是否允许重试（确定性业务错误一律 `false`，避免无意义重试） */
  readonly retryable: boolean
}

/**
 * 全仓业务错误码唯一真理源（简体中文文案 + 异步任务重试策略）。
 * `message` 中的每一个 `{{placeholder}}` 必须与 `params` 声明严格一一对应，并由单元测试机械验证。
 */
export const ERROR_CATALOG = {
  // 400 Bad Request
  BAD_REQUEST: {
    status: 400,
    message: '请求参数不合法',
    params: [],
    retryable: false,
  },
  VALIDATION_ERROR: {
    status: 400,
    message: '请求参数校验失败',
    params: [],
    retryable: false,
  },
  INVALID_CURSOR: {
    status: 400,
    message: '分页游标无效或已过期',
    params: [],
    retryable: false,
  },
  EMPTY_PATCH: {
    status: 400,
    message: '更新请求至少需要提供一个有效字段',
    params: [],
    retryable: false,
  },

  // 401 Unauthorized
  UNAUTHORIZED: {
    status: 401,
    message: '请先登录后再继续操作',
    params: [],
    retryable: false,
  },
  SESSION_EXPIRED: {
    status: 401,
    message: '登录会话已过期，请重新登录',
    params: [],
    retryable: false,
  },
  INVALID_CREDENTIALS: {
    status: 401,
    message: '账号或密码错误',
    params: [],
    retryable: false,
  },

  // 403 Forbidden
  FORBIDDEN: {
    status: 403,
    message: '无权执行操作：{{action}}',
    params: ['action'],
    retryable: false,
  },
  DATA_SCOPE_DENIED: {
    status: 403,
    message: '无权访问当前数据范围外的{{resource}}',
    params: ['resource'],
    retryable: false,
  },
  TENANT_ACCESS_DENIED: {
    status: 403,
    message: '无权访问租户 {{tenantId}} 的数据',
    params: ['tenantId'],
    retryable: false,
  },
  ACCOUNT_DISABLED: {
    status: 403,
    message: '当前账号已被禁用',
    params: [],
    retryable: false,
  },
  TWO_FACTOR_REQUIRED: {
    status: 403,
    message: '请先绑定验证器并开启两步验证',
    params: [],
    retryable: false,
  },
  STEP_UP_REQUIRED: {
    status: 403,
    message: '请再次验证身份后继续操作',
    params: [],
    retryable: false,
  },
  STEP_UP_INVALID: {
    status: 403,
    message: '身份验证失败或已过期，请重新验证',
    params: [],
    retryable: false,
  },
  PASSWORD_CHANGE_REQUIRED: {
    status: 403,
    message: '首次登录或密码已被重置，请先修改密码后再继续操作',
    params: [],
    retryable: false,
  },

  // 404 Not Found
  NOT_FOUND: {
    status: 404,
    message: '未找到对应的{{resource}}',
    params: ['resource'],
    retryable: false,
  },

  // 409 Conflict
  CONFLICT: {
    status: 409,
    message: '{{resource}}已存在',
    params: ['resource'],
    retryable: false,
  },
  UNIQUE_VIOLATION: {
    status: 409,
    message: '{{resource}}的 {{field}}（{{value}}）已被占用',
    params: ['resource', 'field', 'value'],
    retryable: false,
  },
  STATE_TRANSITION_CONFLICT: {
    status: 409,
    message: '{{resource}}无法从状态 {{from}} 变更为 {{to}}',
    params: ['resource', 'from', 'to'],
    retryable: false,
  },
  IDEMPOTENCY_IN_FLIGHT: {
    status: 409,
    message: '幂等键 {{key}} 对应的请求正在处理中，请稍后重试',
    params: ['key'],
    retryable: true,
  },
  OPTIMISTIC_LOCK_CONFLICT: {
    status: 409,
    message: '{{resource}}已被并发修改，请刷新后重试',
    params: ['resource'],
    retryable: true,
  },
  IMMUTABLE_RESOURCE: {
    status: 409,
    message: '{{resource}}为内置不可变配置，禁止{{operation}}',
    params: ['resource', 'operation'],
    retryable: false,
  },

  // 422 Unprocessable Content
  UNPROCESSABLE_ENTITY: {
    status: 422,
    message: '{{reason}}',
    params: ['reason'],
    retryable: false,
  },
  IDEMPOTENCY_KEY_MISMATCH: {
    status: 422,
    message: '幂等键 {{key}} 已被用于不同的请求内容',
    params: ['key'],
    retryable: false,
  },
  DEPENDENCY_IN_USE: {
    status: 422,
    message: '{{resource}}正被{{dependent}}引用，无法删除',
    params: ['resource', 'dependent'],
    retryable: false,
  },
  INVALID_PARAM_VALUE: {
    status: 422,
    message: '参数 {{key}} 的值与声明类型 {{valueType}} 不匹配',
    params: ['key', 'valueType'],
    retryable: false,
  },

  // 429 Too Many Requests
  RATE_LIMITED: {
    status: 429,
    message: '请求过于频繁，请在 {{retryAfterSeconds}} 秒后重试',
    params: ['retryAfterSeconds'],
    retryable: true,
  },
  ACCOUNT_LOCKED: {
    status: 429,
    message: '登录失败次数过多，账号已暂时锁定，请在 {{retryAfterMinutes}} 分钟后重试',
    params: ['retryAfterMinutes'],
    retryable: false,
  },

  // 500 Internal Server Error
  INTERNAL_SERVER_ERROR: {
    status: 500,
    message: '服务器内部发生未知错误',
    params: [],
    retryable: true,
  },
} as const satisfies Record<string, BusinessErrorDefinition>

export type ErrorCode = keyof typeof ERROR_CATALOG

export type ErrorParamValue = string | number | boolean

export type ErrorParamsFor<TCode extends ErrorCode> =
  (typeof ERROR_CATALOG)[TCode]['params'][number] extends never
    ? Record<never, never>
    : Record<(typeof ERROR_CATALOG)[TCode]['params'][number], ErrorParamValue>

export const ErrorIssueSchema = z.object({
  path: z.array(z.union([z.string(), z.int()])),
  message: z.string(),
  code: z.string().optional(),
})
export type ErrorIssue = z.infer<typeof ErrorIssueSchema>

export const ErrorParamValueSchema = z.union([z.string(), z.number(), z.boolean()])

export const StepUpChallengeSchema = z.object({
  challenge: z.string().regex(/^[\w-]{43}$/),
  operation: z.string(),
  method: z.enum(['totp', 'password', 'passkey']),
  rpId: z.string(),
  reusable: z.boolean(),
})
export type StepUpChallenge = z.infer<typeof StepUpChallengeSchema>

export const ErrorDataSchema = z.object({
  stepUp: StepUpChallengeSchema.optional(),
  params: z.record(z.string(), ErrorParamValueSchema).optional(),
  issues: z.array(ErrorIssueSchema).optional(),
  traceId: z.string().optional(),
})
export type ErrorData = z.infer<typeof ErrorDataSchema>

/**
 * 纯 JSON 扁平错误响应体结构，供 RPC 与 OpenAPI `/api/v1/*` 错误编码器共用。
 */
export const ErrorResponseSchema = z.object({
  stepUp: StepUpChallengeSchema.optional(),
  code: z.string(),
  message: z.string(),
  params: z.record(z.string(), ErrorParamValueSchema).optional(),
  issues: z.array(ErrorIssueSchema).optional(),
  traceId: z.string().optional(),
})
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>

const PLACEHOLDER_REGEX = /\{\{([a-zA-Z0-9_]+)\}\}/g

/**
 * 按出现顺序提取模板中所有去重后的 `{{placeholder}}` 变量名。
 */
export function extractPlaceholders(template: string): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const match of template.matchAll(PLACEHOLDER_REGEX)) {
    const name = match[1]
    if (name !== undefined && !seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/**
 * 根据 `ERROR_CATALOG` 模板与强类型参数渲染最终错误提示语。
 */
export function formatErrorMessage<TCode extends ErrorCode>(
  code: TCode,
  ...args: (typeof ERROR_CATALOG)[TCode]['params'][number] extends never
    ? []
    : [params: ErrorParamsFor<TCode>]
): string {
  const entry = ERROR_CATALOG[code]
  const params = args[0] as Record<string, ErrorParamValue> | undefined
  if (!params) {
    return entry.message
  }
  return entry.message.replaceAll(PLACEHOLDER_REGEX, (fullMatch, key: string) => {
    const value = params[key]
    return value === undefined ? fullMatch : String(value)
  })
}

/**
 * 业务错误码到 8 个业务 HTTP 状态码的映射表。
 */
export const ERROR_STATUS_MAP = Object.fromEntries(
  (Object.entries(ERROR_CATALOG) as [ErrorCode, BusinessErrorDefinition][]).map(([code, def]) => [
    code,
    def.status,
  ]),
) as { readonly [K in ErrorCode]: (typeof ERROR_CATALOG)[K]['status'] }

/**
 * 基础设施错误码到 HTTP 状态码（`304/413/502/503/504`）的映射表。
 */
export const INFRA_ERROR_STATUS_MAP = Object.fromEntries(
  (Object.entries(INFRA_ERROR_CATALOG) as [InfraErrorCode, InfraErrorDefinition][]).map(
    ([code, def]) => [code, def.status],
  ),
) as { readonly [K in InfraErrorCode]: (typeof INFRA_ERROR_CATALOG)[K]['status'] }

/**
 * 合并后的完整状态码映射表，可直接传入 oRPC `errorStatuses`。
 */
export const ALL_ERROR_STATUS_MAP = {
  ...ERROR_STATUS_MAP,
  ...INFRA_ERROR_STATUS_MAP,
} as const

/**
 * 从 `ERROR_CATALOG` 挑选错误码子集并生成带 `ErrorDataSchema` 的 oRPC `ErrorMap`。
 */
export function pickOrpcErrors<const TCodes extends readonly ErrorCode[]>(
  codes: TCodes,
): { [K in TCodes[number]]: { readonly message: string; readonly data: typeof ErrorDataSchema } } {
  const entries = codes.map((code) => [
    code,
    {
      message: ERROR_CATALOG[code].message,
      data: ErrorDataSchema,
    } satisfies ErrorMapItem,
  ])
  return Object.fromEntries(entries) as {
    [K in TCodes[number]]: { readonly message: string; readonly data: typeof ErrorDataSchema }
  }
}
