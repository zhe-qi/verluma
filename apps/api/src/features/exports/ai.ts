import { Effect } from 'effect'
import { z } from 'zod'

import { defineWriteTool, type AiCapabilityContribution } from '#shared/ai-capabilities'
import { createPreview, type ProposalFormatSpec } from '#shared/ai-write-proposal'
import { CreateExportJobInputSchema, type Permission } from '@verluma/contract'

import { EXPORT_JOB_READ_PERMISSION } from './logic.ts'
import { createExportJob } from './service.ts'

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
        schema: z.strictObject(CreateExportJobInputSchema.shape),
        proposalSpec,
        readPermissions: (args) => {
          const jobType = CreateExportJobInputSchema.shape.jobType.safeParse(
            typeof args === 'object' && args !== null && 'jobType' in args
              ? args.jobType
              : undefined,
          )
          // 缺失或非法任务类型时覆盖全部导出子权限，避免旧记录把审批读权限降级为仅 `export:read`。
          return jobType.success
            ? ['export:read', EXPORT_JOB_READ_PERMISSION[jobType.data]]
            : [
                ...new Set<Permission>([
                  'export:read',
                  ...Object.values(EXPORT_JOB_READ_PERMISSION),
                ]),
              ]
        },
        buildProposal: (_input, rawArgs, options) =>
          Effect.succeed(
            createPreview(
              '创建数据导出任务',
              'export_job',
              null,
              rawArgs,
              options.redactFields,
              proposalSpec,
            ),
          ),
        execute: (input) => createExportJob(input),
      }),
    ],
  }
}
