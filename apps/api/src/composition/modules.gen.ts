// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { Layer } from 'effect'

import { moduleManifest as aiModule } from '#features/ai/module'
import { moduleManifest as approvalsModule } from '#features/approvals/module'
import { moduleManifest as contextEngineModule } from '#features/context-engine/module'
import { moduleManifest as csvModule } from '#features/csv/module'
import { moduleManifest as departmentsModule } from '#features/departments/module'
import { moduleManifest as dictsModule } from '#features/dicts/module'
import { moduleManifest as enterpriseIdentityModule } from '#features/enterprise-identity/module'
import { moduleManifest as excelizeModule } from '#features/excelize/module'
import { moduleManifest as exportsModule } from '#features/exports/module'
import { moduleManifest as externalDictsModule } from '#features/external-dicts/module'
import { moduleManifest as externalNoticesModule } from '#features/external-notices/module'
import { moduleManifest as externalModule } from '#features/external/module'
import { moduleManifest as importsModule } from '#features/imports/module'
import { moduleManifest as noticesModule } from '#features/notices/module'
import { moduleManifest as opsModule } from '#features/ops/module'
import { moduleManifest as printingModule } from '#features/printing/module'
import { moduleManifest as proposalsModule } from '#features/proposals/module'
import { type AppEnv } from '#infra/env'
import { createModuleRegistry, moduleLayers, moduleTasks } from '#shared/module-manifest'

import { moduleManifest as a2aModule } from '../http/plugins/a2a.module.ts'
import { moduleManifest as mcpModule } from '../http/plugins/mcp.module.ts'

const installedModuleIds = [
  'a2a',
  'ai',
  'ai-disable',
  'ai-runs',
  'approvals',
  'audit-logs',
  'auth',
  'context-engine',
  'csv',
  'dashboard',
  'departments',
  'dict-health',
  'dicts',
  'enterprise-identity',
  'excelize',
  'exports',
  'external',
  'external-dicts',
  'external-notices',
  'imports',
  'mcp',
  'notices',
  'notifications',
  'ops',
  'params',
  'printing',
  'proposals',
  'resources',
  'roles',
  'users',
] as const

const activeModules = [
  aiModule,
  approvalsModule,
  contextEngineModule,
  csvModule,
  departmentsModule,
  dictsModule,
  enterpriseIdentityModule,
  excelizeModule,
  exportsModule,
  externalModule,
  externalDictsModule,
  noticesModule,
  externalNoticesModule,
  importsModule,
  opsModule,
  printingModule,
  proposalsModule,
  a2aModule,
  mcpModule,
] as const
export const moduleRegistry = createModuleRegistry(activeModules, installedModuleIds)

export function buildModuleLayers(env: AppEnv) {
  return Layer.mergeAll(
    Layer.empty,
    ...moduleLayers(aiModule, env),
    ...moduleLayers(approvalsModule, env),
    ...moduleLayers(contextEngineModule, env),
    ...moduleLayers(csvModule, env),
    ...moduleLayers(departmentsModule, env),
    ...moduleLayers(dictsModule, env),
    ...moduleLayers(enterpriseIdentityModule, env),
    ...moduleLayers(excelizeModule, env),
    ...moduleLayers(exportsModule, env),
    ...moduleLayers(externalModule, env),
    ...moduleLayers(externalDictsModule, env),
    ...moduleLayers(noticesModule, env),
    ...moduleLayers(externalNoticesModule, env),
    ...moduleLayers(importsModule, env),
    ...moduleLayers(opsModule, env),
    ...moduleLayers(printingModule, env),
    ...moduleLayers(proposalsModule, env),
    ...moduleLayers(a2aModule, env),
    ...moduleLayers(mcpModule, env),
  )
}

export function createModuleTasks() {
  return [
    ...moduleTasks(aiModule),
    ...moduleTasks(approvalsModule),
    ...moduleTasks(contextEngineModule),
    ...moduleTasks(csvModule),
    ...moduleTasks(departmentsModule),
    ...moduleTasks(dictsModule),
    ...moduleTasks(enterpriseIdentityModule),
    ...moduleTasks(excelizeModule),
    ...moduleTasks(exportsModule),
    ...moduleTasks(externalModule),
    ...moduleTasks(externalDictsModule),
    ...moduleTasks(noticesModule),
    ...moduleTasks(externalNoticesModule),
    ...moduleTasks(importsModule),
    ...moduleTasks(opsModule),
    ...moduleTasks(printingModule),
    ...moduleTasks(proposalsModule),
    ...moduleTasks(a2aModule),
    ...moduleTasks(mcpModule),
  ]
}
