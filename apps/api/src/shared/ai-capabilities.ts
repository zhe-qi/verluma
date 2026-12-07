import { Context, Effect, Layer } from 'effect'

import {
  type AiCapabilityContribution,
  type AiPageCapability,
  type AiReadToolCapability,
  type AiToolServices,
  type AiWriteToolCapability,
} from '#shared/ai-capability-types'
import { type AppError } from '#shared/errors'
import { type CoreRouterServices } from '#shared/module-manifest'
import { type Permission } from '@verluma/contract'

export * from './ai-capability-types.ts'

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
  readonly resolveRetentionDays: () => Effect.Effect<number, AppError, CoreRouterServices>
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
