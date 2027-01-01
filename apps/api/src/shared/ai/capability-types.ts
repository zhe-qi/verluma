import { type Context, Effect } from 'effect'
import { memoize } from 'effect/Function'
import { z } from 'zod'

import type { DbService } from '#infra/db.layer'
import type { AiCreateFieldProjection } from '#shared/ai/field-projection'
import { redactAiFieldsWithStats, redactAiRecord } from '#shared/ai/snapshot-projection'
import type { ProposalFormatSpec } from '#shared/ai/write-proposal'
import type { DataScopePlan } from '#shared/data-scope/plan'
import { appError, type AppError, type CapacityUnavailable } from '#shared/errors'
import type { CoreRouterServices, ModuleRegistry } from '#shared/module-manifest'
import type {
  AuthenticatedUser,
  CurrentActor,
  CurrentRequestContext,
} from '#shared/request-context'
import {
  type AiActionableToolError,
  type AiWriteProposal,
  type Permission,
  RecordStatusSchema,
  UuidSchema,
} from '@verluma/contract'
import type { CurrentWideEvent } from '@verluma/runtime'

export { aiPaginationShape } from '#shared/agent-query'

export const aiKeywordSchema = z.string().trim().max(100).optional().describe('搜索关键词')
export const aiRecordStatusSchema = RecordStatusSchema.optional().describe('启用或停用状态')
export const aiRecordIdSchema = UuidSchema.describe('记录 ID')
export const aiOptionalRecordIdSchema = aiRecordIdSchema.optional()

type AiPageSearchField = 'keyword' | 'status'

export type AiJson = z.output<ReturnType<typeof z.json>>

export type AiRecoverableToolResult = {
  readonly kind: 'recoverable_error'
  readonly error: AiActionableToolError
}

export type AiToolServices =
  | CoreRouterServices
  | ModuleRegistry
  | Context.Service.Identifier<
      typeof CurrentActor | typeof CurrentRequestContext | typeof CurrentWideEvent
    >

export interface AiPageForm {
  readonly permission: Permission
  readonly description: string
  readonly schema: z.ZodType
  readonly prepare: (
    input: unknown,
  ) => Effect.Effect<Record<string, string>, AppError, AiToolServices>
  readonly verify: (receipt: {
    fields: Record<string, string>
    id: string
    updatedAt: string
    values: Record<string, string>
    startedAt: string
  }) => Effect.Effect<boolean, AppError, AiToolServices>
}

export interface AiPageCapability {
  readonly form?: AiPageForm
  readonly pathname: string
  readonly title: string
  readonly permission: Permission
  readonly search?: readonly AiPageSearchField[]
  /** 除可导航设置的 search 外，允许读取但不允许模型设置的筛选项。 */
  readonly observedFilters?: readonly string[]
  /** 未声明时不接受选中项回执。带行级范围的页面还需批量复核所选 ID。 */
  readonly selectionPermission?: Permission
  readonly filterVisibleSelectionIds?: (
    ids: readonly string[],
    scope: DataScopePlan,
  ) => Effect.Effect<ReadonlySet<string>, AppError, DbService>
}

interface AiReadToolPlan {
  readonly args: AiJson
  readonly cardArgs: AiJson
  readonly permission: Permission
  readonly requiredReadPermissions: readonly [Permission, ...Permission[]]
  readonly execute: () => Effect.Effect<unknown, AppError, AiToolServices>
}

type ReadPermissions = readonly [Permission, ...Permission[]]

export interface AiReadToolCapability {
  readonly name: string
  readonly description: string
  /** 仅限预先选择的业务步骤，按当前权限复核版本化技能。普通文档不得在这里作为指令。 */
  readonly stepGuide?: (allowed: ReadonlySet<Permission>) => string | undefined
  readonly fallbackPermission: Permission
  /** 仅固定权限且无自定义可见性分支的工具能作为业务技能的必要能力。 */
  readonly fixedReadPermissions?: ReadPermissions
  /** 目标可见性不能仅靠主体范围快照复核时，只保留本次调用的状态。 */
  readonly currentTurnOnly?: boolean
  readonly canReplayFilters?: (stored: AiJson) => boolean
  /** 对须严格区分已核实和未知项的判定，用脱敏投影直接结束本轮。 */
  readonly finalAnswer?: (result: AiJson, args: AiJson) => string
  readonly inputSchema: (allowed: ReadonlySet<Permission>) => Record<string, unknown> | null
  readonly parse: (input: unknown) => AiReadToolPlan
  /** 旧卡片按当前业务规则重裁，模型投影和审计摘要由重裁后的卡片重建。 */
  readonly projectCardResult?: (value: AiJson) => AiJson
  readonly reprojectStoredResult?: (
    value: AiJson,
    redactFields: ReadonlySet<string>,
    storedModelOutput?: AiJson,
  ) => { cardResult: AiJson; modelOutput: AiJson }
  readonly projectForModel: (
    value: AiJson,
    redactFields: ReadonlySet<string>,
  ) => { readonly value: AiJson; readonly hits: number }
  readonly failureReadPermissions?: (input: unknown) => readonly Permission[]
}

type ProposalOptions = { readonly redactFields: ReadonlySet<string>; readonly lock: boolean }

export interface AiWriteToolCapability {
  readonly name: string
  readonly description: string
  readonly permission: Permission
  readonly readPermission: Permission
  readonly schema: z.ZodType
  readonly proposalSpec: ProposalFormatSpec
  readonly createFieldProjection?: AiCreateFieldProjection
  readonly readPermissions?: (args?: unknown) => readonly Permission[] | null
  /** 写入范围由业务定义。审批时必须与预览完全一致，扩权也须重新确认。 */
  readonly confirmationScope?: (actor: AuthenticatedUser, args: AiJson) => DataScopePlan | undefined
  /** 同时涉及多个账号时，须在审批框架单独锁操作者之前按统一顺序锁定。 */
  readonly lockApprovalUsers?: (args: AiJson) => Effect.Effect<void, AppError, AiToolServices>
  readonly normalizeArgs?: (
    args: Record<string, AiJson>,
    proposal: AiWriteProposal,
  ) => Record<string, AiJson>
  readonly buildProposal: (
    args: Record<string, AiJson>,
    options: ProposalOptions,
  ) => Effect.Effect<AiWriteProposal, AppError, AiToolServices>
  readonly execute: (
    args: AiJson,
  ) => Effect.Effect<{ readonly id: string }, AppError | CapacityUnavailable, AiToolServices>
  readonly filterVisibleAuditTargetIds?: (
    resourceIds: readonly string[],
    scope: DataScopePlan,
  ) => Effect.Effect<ReadonlySet<string>, AppError, AiToolServices>
}

export interface AiBusinessSkill {
  readonly name: string
  readonly description: string
  readonly requiredTools: readonly string[]
  readonly version: string
  readonly body: string
}

export const DEFAULT_AI_RETENTION_DAYS = 180

export interface AiCapabilityContribution {
  readonly pages?: readonly AiPageCapability[]
  readonly skills?: readonly AiBusinessSkill[]
  readonly readTools?: readonly AiReadToolCapability[]
  readonly writeTools?: readonly AiWriteToolCapability[]
  readonly verifyAuditLogAccess?: (
    auditLogId: string,
  ) => Effect.Effect<void, AppError, AiToolServices>
  /** 已配置但无效时返回 null，避免据此删除会话和关联审计。 */
  readonly resolveRetentionDays?: () => Effect.Effect<number | null, AppError, DbService>
}

function pickModelFields(value: AiJson, keys: readonly string[]): AiJson {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)))
}

function projectOffsetResult(value: AiJson, keys: readonly string[]): AiJson {
  // 同一查询可以按 ID 返回详情或返回需要补充条件的状态。
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.items)) {
    return pickModelFields(value, keys)
  }
  const pagination = pickModelFields(value.pagination ?? null, [
    'page',
    'pageSize',
    'total',
    'totalPages',
  ])
  return {
    items: value.items.map((item) => pickModelFields(item, keys)),
    ...(pagination && { pagination }),
  }
}

export function projectModelFields(
  value: AiJson,
  keys: readonly string[],
  redactFields: ReadonlySet<string>,
): { readonly value: AiJson; readonly hits: number } {
  const { value: redacted, hits } = redactAiFieldsWithStats(value, redactFields)
  if (Array.isArray(redacted)) {
    return { value: redacted.map((item) => pickModelFields(item, keys)), hits }
  }
  if (redacted !== null && typeof redacted === 'object' && Array.isArray(redacted.items)) {
    return {
      value: {
        ...Object.fromEntries(
          Object.entries(redacted).filter(([key]) => key === 'pagination' || key === 'nextCursor'),
        ),
        items: redacted.items.map((item) => pickModelFields(item, keys)),
      },
      hits,
    }
  }
  return { value: pickModelFields(redacted, keys), hits }
}

const JsonSchema = z.json()
export const AI_READ_TOOL_VERSION = 3
const readToolArgs = z.object({ toolVersion: z.literal(AI_READ_TOOL_VERSION) })
// 只复用不随权限变化的参数结构。工具可见性和筛选字段仍按本次请求计算。
const staticInputSchema = memoize((schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' }))

export function defineReadTool<S extends z.ZodRawShape>(config: {
  name: string
  description: string
  shape: S
  /** 可选筛选项的附加读权。目录、直接调用和旧快照都要检查。 */
  filterPermissions?: Partial<Record<keyof S & string, Permission>>
  required:
    | Permission
    | ReadPermissions
    | ((input: z.output<z.ZodObject<S>>) => Permission | ReadPermissions)
  currentTurnOnly?: boolean
  finalAnswer?: AiReadToolCapability['finalAnswer']
  inputSchema?: (
    allowed: ReadonlySet<Permission>,
    baseSchema: z.ZodObject<S>,
  ) => Record<string, unknown> | null
  /** 标准单对象查询的卡片和模型共享字段。 */
  objectFields?: readonly [string, ...string[]]
  /** 偏移分页的行字段白名单，同时约束当前卡片、模型和历史回放。 */
  offsetFields?: readonly [string, ...string[]]
  /** 额外只允许页面卡片展示的行字段，不会扩展模型投影。 */
  cardOnlyFields?: readonly string[]
  modelFields?: readonly string[]
  sanitizeResult?: (value: AiJson) => AiJson
  projectForModel?: AiReadToolCapability['projectForModel']
  /** 只将展示或导航所需的参数传给卡片，默认不展示查询输入。 */
  projectCardArgs?: (input: z.output<z.ZodObject<S>>) => AiJson
  failureReadPermissions?: AiReadToolCapability['failureReadPermissions']
  execute: (input: z.output<z.ZodObject<S>>) => Effect.Effect<unknown, AppError, AiToolServices>
}): AiReadToolCapability {
  const { name, description, required, offsetFields, objectFields } = config
  const cardFields = offsetFields && [...offsetFields, ...(config.cardOnlyFields ?? [])]
  const sanitizeResult = cardFields
    ? (value: AiJson) => projectOffsetResult(value, cardFields)
    : objectFields
      ? (value: AiJson) => pickModelFields(value, objectFields)
      : config.sanitizeResult
  const project: AiReadToolCapability['projectForModel'] =
    config.projectForModel ??
    ((value, fields) =>
      projectModelFields(value, offsetFields ?? objectFields ?? config.modelFields ?? [], fields))
  const schema = z.strictObject(config.shape)
  const filters = Object.entries<Permission | undefined>(config.filterPermissions ?? {})
  const additional = (input: unknown) =>
    filters.flatMap(([key, permission]) =>
      permission && input && typeof input === 'object' && Object.hasOwn(input, key)
        ? [permission]
        : [],
    )
  const fixed =
    typeof required === 'function'
      ? undefined
      : typeof required === 'string'
        ? ([required] as const)
        : required
  return {
    name,
    description,
    fallbackPermission: fixed?.[0] ?? 'ai:use',
    fixedReadPermissions: config.inputSchema ? undefined : fixed,
    currentTurnOnly: config.currentTurnOnly,
    finalAnswer: config.finalAnswer,
    inputSchema(allowed) {
      if (config.inputSchema) {
        return config.inputSchema(allowed, schema)
      }
      if (fixed?.some((permission) => !allowed.has(permission))) {
        return null
      }
      if (filters.length) {
        const visible = Object.fromEntries(Object.entries(config.shape))
        for (const [key, permission] of filters) {
          if (permission && !allowed.has(permission)) {
            delete visible[key]
          }
        }
        return z.toJSONSchema(z.strictObject(visible), { io: 'input' })
      }
      return staticInputSchema(schema)
    },
    // 筛选字段可能已被脱敏，须确认生成快照时记录了实际使用的附加读权。
    canReplayFilters: filters.length ? (stored) => readToolArgs.validate(stored) : undefined,
    parse(input) {
      const parsed = schema.parse(input)
      const args = JsonSchema.parse(parsed)
      const selected = typeof required === 'function' ? required(parsed) : required
      const base = typeof selected === 'string' ? ([selected] as const) : selected
      const requiredReadPermissions: ReadPermissions = [...base, ...new Set(additional(parsed))]
      return {
        args,
        cardArgs: config.projectCardArgs?.(parsed) ?? null,
        permission: requiredReadPermissions[0],
        requiredReadPermissions,
        execute: () => config.execute(parsed),
      }
    },
    projectCardResult: sanitizeResult,
    reprojectStoredResult: sanitizeResult
      ? (value, fields, storedModelOutput) => {
          const cardResult = sanitizeResult(redactAiFieldsWithStats(value, fields).value)
          // 不从卡片补全旧模型快照没有的字段。
          const source =
            (offsetFields || objectFields) && storedModelOutput !== undefined
              ? offsetFields
                ? projectOffsetResult(storedModelOutput, offsetFields)
                : sanitizeResult(storedModelOutput)
              : cardResult
          return { cardResult, modelOutput: project(source, fields).value }
        }
      : undefined,
    projectForModel: sanitizeResult
      ? (value, fields) => project(sanitizeResult(value), fields)
      : project,
    failureReadPermissions: filters.length
      ? (input) => [...additional(input), ...(config.failureReadPermissions?.(input) ?? [])]
      : config.failureReadPermissions,
  }
}

function parseToolInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
): Effect.Effect<z.output<S>, AppError> {
  const parsed = schema.safeParse(input)
  return parsed.success
    ? Effect.succeed(parsed.data)
    : Effect.fail(appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' }))
}

export function defineWriteTool<S extends z.ZodType>(config: {
  name: string
  description: string
  permission: Permission
  readPermission: Permission
  schema: S
  proposalSpec: ProposalFormatSpec
  createFieldProjection?: AiCreateFieldProjection
  readPermissions?: AiWriteToolCapability['readPermissions']
  confirmationScope?: AiWriteToolCapability['confirmationScope']
  lockApprovalUsers?: (input: z.output<S>) => Effect.Effect<void, AppError, AiToolServices>
  normalizeArgs?: AiWriteToolCapability['normalizeArgs']
  buildProposal: (
    input: z.output<S>,
    rawArgs: Record<string, AiJson>,
    options: ProposalOptions,
  ) => Effect.Effect<AiWriteProposal, AppError, AiToolServices>
  execute: (
    input: z.output<S>,
    rawArgs: AiJson,
  ) => Effect.Effect<{ readonly id: string }, AppError | CapacityUnavailable, AiToolServices>
  filterVisibleAuditTargetIds?: AiWriteToolCapability['filterVisibleAuditTargetIds']
}): AiWriteToolCapability {
  const { lockApprovalUsers } = config
  return {
    ...config,
    lockApprovalUsers: lockApprovalUsers
      ? (args) => parseToolInput(config.schema, args).pipe(Effect.flatMap(lockApprovalUsers))
      : undefined,
    buildProposal: (rawArgs, options) =>
      parseToolInput(config.schema, rawArgs).pipe(
        Effect.flatMap((input) => config.buildProposal(input, rawArgs, options)),
      ),
    execute: (rawArgs) =>
      parseToolInput(config.schema, rawArgs).pipe(
        Effect.flatMap((input) => config.execute(input, rawArgs)),
      ),
  }
}

type DirectoryRow = { id: string; name: string; code: string }

export function semanticMatch(
  rows: readonly DirectoryRow[],
  exact: (row: DirectoryRow) => boolean,
  fields: ReadonlySet<string>,
) {
  const matches = rows.filter(exact)
  const best = matches.length ? matches : rows
  if (!best.length) {
    return { kind: 'not_found' } as const
  }
  if (best.length === 1) {
    return { kind: 'resolved', row: best[0]! } as const
  }
  const candidates = best.slice(0, 5).flatMap((row) => {
    const safe = redactAiRecord(row, fields)
    if (typeof safe.id !== 'string') {
      return []
    }
    return [
      {
        id: safe.id,
        label:
          typeof safe.name === 'string' && !fields.has('label')
            ? safe.name.slice(0, 120)
            : '候选记录',
        ...(typeof safe.code === 'string' && { code: safe.code.slice(0, 64) }),
      },
    ]
  })
  return { kind: 'ambiguous', candidates } as const
}

export function ambiguousMatchError(
  message: string,
  hint: string,
  candidates: NonNullable<AiActionableToolError['candidates']>,
): AiRecoverableToolResult {
  return {
    kind: 'recoverable_error',
    error: { code: 'AMBIGUOUS_MATCH', message, hint, candidates, retryable: true },
  }
}

export const AI_TARGET_CHANGED_MESSAGE = '目标数据已变更，请重新发起审批以核对最新差异' as const

export function aiTargetChangedError() {
  return appError('CONFLICT', { resource: 'AI 会话' }, { message: AI_TARGET_CHANGED_MESSAGE })
}
