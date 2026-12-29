import { Effect } from 'effect'
import { z } from 'zod'

import { defineWriteTool, type AiCapabilityContribution } from '#shared/ai-capability-types'
import { createPreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import {
  CreateExportJobInputSchema,
  ExportJobTypeSchema,
  EXPORT_JOB_READ_PERMISSION,
} from '@verluma/contract'

import { createExportJob } from './service.ts'

const exportJobType = z.object({ jobType: ExportJobTypeSchema })

/** 创建导出任务创建卡的展示规则：字段中文标签同时充当展示白名单。 */
const proposalSpec = {
  fieldLabels: {
    jobType: '导出类型',
    format: '导出格式',
    filters: '筛选条件',
  },
  displayNameFields: ['jobType'],
} satisfies ProposalFormatSpec

/**
 * exports 切片对 AI 助手的贡献：页面可达性 + 创建导出任务写工具。
 * 读权限按目标 `jobType` 收窄到对应业务读权限，避免仅凭 `export:read` 越权导出其他业务数据。
 */
export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/exports', title: '导入导出', permission: 'export:read' }],
    writeTools: [
      defineWriteTool({
        name: 'createExportJob',
        description: '创建数据导出任务',
        permission: 'export:create',
        readPermission: 'export:read',
        schema: CreateExportJobInputSchema,
        proposalSpec,
        readPermissions: (args) => {
          const parsed = exportJobType.safeParse(args)
          return parsed.success
            ? ['export:read', EXPORT_JOB_READ_PERMISSION[parsed.data.jobType]]
            : null
        },
        buildProposal: (input, _rawArgs, options) =>
          Effect.succeed(
            createPreview(
              '创建数据导出任务',
              'export_job',
              null,
              input,
              options.redactFields,
              proposalSpec,
            ),
          ),
        execute: (input) => createExportJob(input),
      }),
    ],
  }
}
