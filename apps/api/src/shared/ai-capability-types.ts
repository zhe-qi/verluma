import { type Context, Effect } from 'effect'
import { z } from 'zod'

import type { DbService } from '#infra/db.layer'
import type { AiCreateFieldProjection } from '#shared/ai-field-projection'
import { redactAiFieldsWithStats, redactAiRecord } from '#shared/ai-snapshot-projection'
import type { ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError, type AppError } from '#shared/errors'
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
}

interface AiReadToolPlan {
  readonly args: AiJson
  readonly permission: Permission
  readonly requiredReadPermissions: readonly [Permission, ...Permission[]]
  readonly execute: () => Effect.Effect<unknown, AppError, AiToolServices>
}

export interface AiReadToolCapability {
  readonly name: string
  readonly description: string
  readonly fallbackPermission: Permission
  readonly inputSchema: (allowed: ReadonlySet<Permission>) => Record<string, unknown> | null
  readonly parse: (input: unknown) => AiReadToolPlan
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
  readonly readPermissions?: (args?: unknown) => readonly Permission[]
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
  ) => Effect.Effect<{ readonly id: string }, AppError, AiToolServices>
  readonly filterVisibleAuditTargetIds?: (
    resourceIds: readonly string[],
    scope: DataScopePlan,
  ) => Effect.Effect<ReadonlySet<string>, AppError, AiToolServices>
}

export interface AiCapabilityContribution {
  readonly pages?: readonly AiPageCapability[]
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
    | ((input: z.output<z.ZodObject<S>>) => Permission | readonly [Permission, ...Permission[]])
  inputSchema?: (
    allowed: ReadonlySet<Permission>,
    baseSchema: z.ZodObject<S>,
  ) => Record<string, unknown> | null
  modelFields?: readonly string[]
  projectForModel?: AiReadToolCapability['projectForModel']
  projectCardArgs?: AiReadToolCapability['projectCardArgs']
  failureReadPermissions?: AiReadToolCapability['failureReadPermissions']
  execute: (input: z.output<z.ZodObject<S>>) => Effect.Effect<unknown, AppError, AiToolServices>
}): AiReadToolCapability {
  const { name, description, required } = config
  const schema = z.strictObject(config.shape)
  return {
    name,
    description,
    fallbackPermission: typeof required === 'string' ? required : 'ai:use',
    inputSchema(allowed) {
      if (config.inputSchema) {
        return config.inputSchema(allowed, schema)
      }
      if (typeof required === 'string' && !allowed.has(required)) {
        return null
      }
      return z.toJSONSchema(schema, { io: 'input' })
    },
    parse(input) {
      const parsed = schema.parse(input)
      const args = JsonSchema.parse(parsed)
      const selected = typeof required === 'string' ? required : required(parsed)
      const requiredReadPermissions =
        typeof selected === 'string' ? ([selected] as const) : selected
      return {
        args,
        permission: requiredReadPermissions[0],
        requiredReadPermissions,
        execute: () => config.execute(parsed),
      }
    },
    projectForModel:
      config.projectForModel ??
      ((value, redactFields) => projectModelFields(value, config.modelFields ?? [], redactFields)),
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
  normalizeArgs?: AiWriteToolCapability['normalizeArgs']
  buildProposal: (
    input: z.output<S>,
    rawArgs: Record<string, AiJson>,
    options: ProposalOptions,
  ) => Effect.Effect<AiWriteProposal, AppError, AiToolServices>
  execute: (
    input: z.output<S>,
    rawArgs: AiJson,
  ) => Effect.Effect<{ readonly id: string }, AppError, AiToolServices>
  filterVisibleAuditTargetIds?: AiWriteToolCapability['filterVisibleAuditTargetIds']
}): AiWriteToolCapability {
  return {
    ...config,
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
