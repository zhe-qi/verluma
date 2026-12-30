import { Context, Effect, Layer } from 'effect'

import {
  DEFAULT_AI_RETENTION_DAYS,
  type AiCapabilityContribution,
  type AiPageCapability,
  type AiReadToolCapability,
  type AiToolServices,
  type AiWriteToolCapability,
} from '#shared/ai/capability-types'
import { AI_SKILL_READ_TOOL, createAiSkillCatalog } from '#shared/ai/skills'
import { authorizeAction } from '#shared/data-scope/access'
import { appError, type AppError } from '#shared/errors'
import { type Permission } from '@verluma/contract'

export * from './capability-types.ts'

export const authorizeAiPageRead = Effect.fnUntraced(function* (
  page: AiPageCapability,
  field: 'filters' | 'selection',
) {
  const permissions = [page.permission]
  if (field === 'selection') {
    if (!page.selectionPermission) {
      return yield* appError('FORBIDDEN', { action: page.permission })
    }
    if (page.selectionPermission !== page.permission) {
      permissions.push(page.selectionPermission)
    }
  }
  for (const permission of permissions) {
    yield* authorizeAction(permission)
  }
  return permissions
})

export interface AiCapabilityRegistryShape {
  readonly listPages: () => readonly AiPageCapability[]
  readonly getPage: (pathname: string) => AiPageCapability | undefined
  readonly listReadTools: () => readonly AiReadToolCapability[]
  readonly getReadTool: (name: string) => AiReadToolCapability | undefined
  readonly isCurrentSkill: ReturnType<typeof createAiSkillCatalog>['isCurrentSkill']
  readonly listWriteTools: () => readonly AiWriteToolCapability[]
  readonly getWriteTool: (name: string) => AiWriteToolCapability | undefined
  readonly writeToolReadPermissions: (name: string, args?: unknown) => readonly Permission[] | null
  readonly verifyAuditLogAccess: (
    auditLogId: string,
  ) => Effect.Effect<void, AppError, AiToolServices>
  readonly resolveRetentionDays: NonNullable<AiCapabilityContribution['resolveRetentionDays']>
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

  if (readTools.has(AI_SKILL_READ_TOOL) || writeTools.has(AI_SKILL_READ_TOOL)) {
    throw new Error(`AI 工具名称重复注册：${AI_SKILL_READ_TOOL}`)
  }
  const skills = createAiSkillCatalog(
    contributions.flatMap((entry) => entry.skills ?? []),
    readTools,
  )
  if (skills.tool) {
    readTools.set(skills.tool.name, skills.tool)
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
    isCurrentSkill: skills.isCurrentSkill,
    listWriteTools: () => sortedWriteTools,
    getWriteTool: (name) => writeTools.get(name),
    writeToolReadPermissions(name, args) {
      const tool = writeTools.get(name)
      if (!tool) {
        return null
      }
      return tool.readPermissions ? tool.readPermissions(args) : [tool.readPermission]
    },
    verifyAuditLogAccess: (auditLogId) => audit?.verifyAuditLogAccess?.(auditLogId) ?? Effect.void,
    resolveRetentionDays: () =>
      retention?.resolveRetentionDays?.() ?? Effect.succeed(DEFAULT_AI_RETENTION_DAYS),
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
