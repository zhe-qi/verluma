import { Context, Effect, Layer } from 'effect'
import { z } from 'zod'

import { type AiService } from '#infra/ai.layer'
import { type AuditService } from '#infra/audit.layer'
import { type AuthzService } from '#infra/authz.layer'
import { type DbService } from '#infra/db.layer'
import { type EnvService } from '#infra/env'
import { type HatchetService } from '#infra/hatchet.layer'
import { type IdempotencyService } from '#infra/idempotency.layer'
import { type RedisService } from '#infra/redis.layer'
import { type StorageService } from '#infra/storage.layer'
import { type WebhookService } from '#infra/webhook.layer'
import { redactAiFieldsWithStats, redactAiRecord } from '#shared/ai-snapshot-projection'
import { type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { appError, type AppError } from '#shared/errors'
import { type CurrentActor, type CurrentRequestContext } from '#shared/request-context'
import { type DataScopePlan } from '#shared/scope-plan'
import {
  type AiActionableToolError,
  type AiWriteProposal,
  type Permission,
} from '@verluma/contract'
import { type CurrentWideEvent } from '@verluma/runtime'

export type AiJson = z.output<ReturnType<typeof z.json>>

export type AiRecoverableToolResult = {
  readonly kind: 'recoverable_error'
  readonly error: AiActionableToolError
}

type AiBackgroundServices =
  | AiService
  | DbService
  | AuthzService
  | AuditService
  | StorageService
  | HatchetService
  | RedisService
  | WebhookService
  | EnvService
  | IdempotencyService

export type AiToolServices =
  | AiBackgroundServices
  | Context.Service.Identifier<
      typeof CurrentActor | typeof CurrentRequestContext | typeof CurrentWideEvent
    >

export interface AiPageCapability {
  readonly pathname: string
  readonly title: string
  readonly permission: Permission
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
  readonly resolveRetentionDays?: () => Effect.Effect<number, AppError, AiBackgroundServices>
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

export interface AiCapabilityRegistryShape {
  readonly listPages: () => readonly AiPageCapability[]
  readonly getPage: (pathname: string) => AiPageCapability | undefined
  readonly listReadTools: () => readonly AiReadToolCapability[]
  readonly getReadTool: (name: string) => AiReadToolCapability | undefined
  readonly listWriteTools: () => readonly AiWriteToolCapability[]
  readonly getWriteTool: (name: string) => AiWriteToolCapability | undefined
  readonly writeToolReadPermissions: (name: string, args?: unknown) => readonly Permission[]
  readonly verifyAuditLogAccess: (
    auditLogId: string,
  ) => Effect.Effect<void, AppError, AiToolServices>
  readonly resolveRetentionDays: () => Effect.Effect<number, AppError, AiBackgroundServices>
}

export function createAiCapabilityRegistry(
  contributions: readonly AiCapabilityContribution[],
): AiCapabilityRegistryShape {
  const pages = new Map<string, AiPageCapability>()
  const readTools = new Map<string, AiReadToolCapability>()
  const writeTools = new Map<string, AiWriteToolCapability>()
  for (const contribution of contributions) {
    for (const page of contribution.pages ?? []) {
      if (pages.has(page.pathname)) {
        throw new Error(`AI 页面路径重复注册：${page.pathname}`)
      }
      pages.set(page.pathname, page)
    }
    for (const tool of contribution.readTools ?? []) {
      if (readTools.has(tool.name) || writeTools.has(tool.name)) {
        throw new Error(`AI 工具名称重复注册：${tool.name}`)
      }
      readTools.set(tool.name, tool)
    }
    for (const tool of contribution.writeTools ?? []) {
      if (readTools.has(tool.name) || writeTools.has(tool.name)) {
        throw new Error(`AI 工具名称重复注册：${tool.name}`)
      }
      writeTools.set(tool.name, tool)
    }
  }

  const sortedPages = Object.freeze(
    [...pages.values()].sort((a, b) => a.pathname.localeCompare(b.pathname)),
  )
  const sortedReadTools = Object.freeze(
    [...readTools.values()].sort((a, b) => a.name.localeCompare(b.name)),
  )
  const sortedWriteTools = Object.freeze(
    [...writeTools.values()].sort((a, b) => a.name.localeCompare(b.name)),
  )
  const audit = contributions.find((contribution) => contribution.verifyAuditLogAccess)
  const retention = contributions.find((contribution) => contribution.resolveRetentionDays)
  return {
    listPages: () => sortedPages,
    getPage: (pathname) => pages.get(pathname),
    listReadTools: () => sortedReadTools,
    getReadTool: (name) => readTools.get(name),
    listWriteTools: () => sortedWriteTools,
    getWriteTool: (name) => writeTools.get(name),
    writeToolReadPermissions(name, args) {
      const tool = writeTools.get(name)
      return tool ? (tool.readPermissions?.(args) ?? [tool.readPermission]) : []
    },
    verifyAuditLogAccess: (auditLogId) => audit?.verifyAuditLogAccess?.(auditLogId) ?? Effect.void,
    resolveRetentionDays: () => retention?.resolveRetentionDays?.() ?? Effect.succeed(180),
  }
}

export class AiCapabilityRegistry extends Context.Service<
  AiCapabilityRegistry,
  AiCapabilityRegistryShape
>()('@verluma/api/AiCapabilityRegistry') {
  static layer(contributions: readonly AiCapabilityContribution[]) {
    return Layer.sync(AiCapabilityRegistry, () => createAiCapabilityRegistry(contributions))
  }

  static emptyLayer = Layer.sync(AiCapabilityRegistry, () => createAiCapabilityRegistry([]))
}
