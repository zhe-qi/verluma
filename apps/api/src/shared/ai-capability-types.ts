import { type Context, Effect } from 'effect'
import { z } from 'zod'

import type { DbService } from '#infra/db.layer'
import type { AiCreateFieldProjection } from '#shared/ai-field-projection'
import { redactAiFieldsWithStats, redactAiRecord } from '#shared/ai-snapshot-projection'
import type { ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError, type AppError, type CapacityUnavailable } from '#shared/errors'
import type { CoreRouterServices, ModuleRegistry } from '#shared/module-manifest'
import type { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import type { DataScopePlan } from '#shared/scope-plan'
import {
  type AiActionableToolError,
  type AiWriteProposal,
  type Permission,
  RecordStatusSchema,
  UuidSchema,
} from '@verluma/contract'
import type { CurrentWideEvent } from '@verluma/runtime'

/** 模型可见的分页参数：与人工页面解耦，收窄到 50 条以内以控制上下文预算。 */
export const aiPaginationShape = {
  page: z.int().min(1).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}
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

export interface AiPageCapability {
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
  readonly permission: Permission
  readonly requiredReadPermissions: readonly [Permission, ...Permission[]]
  readonly execute: () => Effect.Effect<unknown, AppError, AiToolServices>
}

type ReadPermissions = readonly [Permission, ...Permission[]]

export interface AiReadToolCapability {
  readonly name: string
  readonly description: string
  readonly fallbackPermission: Permission
  /** 仅固定权限且无自定义可见性分支的工具能作为业务技能的必要能力。 */
  readonly fixedReadPermissions?: ReadPermissions
  /** 目标可见性不能仅靠主体范围快照复核时，只保留本次调用的状态。 */
  readonly currentTurnOnly?: boolean
  /** 对须严格区分已核实和未知项的判定，用脱敏投影直接结束本轮。 */
  readonly finalAnswer?: (result: AiJson, args: AiJson) => string
  readonly inputSchema: (allowed: ReadonlySet<Permission>) => Record<string, unknown> | null
  readonly parse: (input: unknown) => AiReadToolPlan
  /** 旧卡片按当前业务规则重裁，模型投影和审计摘要由重裁后的卡片重建。 */
  readonly reprojectStoredResult?: (
    value: AiJson,
    redactFields: ReadonlySet<string>,
  ) => { cardResult: AiJson; modelOutput: AiJson }
  readonly projectForModel: (
    value: AiJson,
    redactFields: ReadonlySet<string>,
  ) => { readonly value: AiJson; readonly hits: number }
  readonly projectCardArgs?: (args: AiJson) => AiJson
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

export interface AiCapabilityContribution {
  readonly pages?: readonly AiPageCapability[]
  readonly skills?: readonly AiBusinessSkill[]
  readonly readTools?: readonly AiReadToolCapability[]
  readonly writeTools?: readonly AiWriteToolCapability[]
  readonly verifyAuditLogAccess?: (
    auditLogId: string,
  ) => Effect.Effect<void, AppError, AiToolServices>
  readonly resolveRetentionDays?: () => Effect.Effect<number, AppError, DbService>
}

function pickModelFields(value: AiJson, keys: readonly string[]): AiJson {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)))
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

export function defineReadTool<S extends z.ZodRawShape>(config: {
  name: string
  description: string
  shape: S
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
  modelFields?: readonly string[]
  sanitizeResult?: (value: AiJson) => AiJson
  projectForModel?: AiReadToolCapability['projectForModel']
  projectCardArgs?: AiReadToolCapability['projectCardArgs']
  failureReadPermissions?: AiReadToolCapability['failureReadPermissions']
  execute: (input: z.output<z.ZodObject<S>>) => Effect.Effect<unknown, AppError, AiToolServices>
}): AiReadToolCapability {
  const { name, description, required, sanitizeResult } = config
  const project: AiReadToolCapability['projectForModel'] =
    config.projectForModel ??
    ((value, fields) => projectModelFields(value, config.modelFields ?? [], fields))
  const schema = z.strictObject(config.shape)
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
      return z.toJSONSchema(schema, { io: 'input' })
    },
    parse(input) {
      const parsed = schema.parse(input)
      const args = JsonSchema.parse(parsed)
      const selected = typeof required === 'function' ? required(parsed) : required
      const requiredReadPermissions =
        typeof selected === 'string' ? ([selected] as const) : selected
      return {
        args,
        permission: requiredReadPermissions[0],
        requiredReadPermissions,
        execute: () => config.execute(parsed),
      }
    },
    reprojectStoredResult: sanitizeResult
      ? (value, fields) => {
          const cardResult = sanitizeResult(value)
          return { cardResult, modelOutput: project(cardResult, fields).value }
        }
      : undefined,
    projectForModel: sanitizeResult
      ? (value, fields) => project(sanitizeResult(value), fields)
      : project,
    projectCardArgs: config.projectCardArgs,
    failureReadPermissions: config.failureReadPermissions,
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
