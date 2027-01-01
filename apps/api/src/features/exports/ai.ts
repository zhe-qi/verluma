import { Effect, Record } from 'effect'
import { z } from 'zod'

import { requireTransferFormat } from '#infra/table-capabilities'
import {
  defineReadTool,
  defineWriteTool,
  type AiCapabilityContribution,
} from '#shared/ai/capability-types'
import { createPreview, type ProposalFormatSpec } from '#shared/ai/write-proposal'
import {
  CreateExportJobInputSchema,
  ExportJobIdInputSchema,
  ExportJobTypeSchema,
  EXPORT_JOB_READ_PERMISSION,
  type ExportJob,
} from '@verluma/contract'

import { createExportJob, exportScope, getExportJobById } from './service.ts'

const exportJobType = z.object({ jobType: ExportJobTypeSchema })

const stateText = {
  pending: '已受理，尚未生成文件。',
  approval: '处于业务审批阶段，尚未生成文件。请到导出任务查看是否需要发起或重新提交审批。',
  publishing: '正在处理文件，尚未确认生成结果。',
  cancelled: '已取消。',
  rejected: '业务审批已驳回。',
  failed: '执行失败。当前回执未提供具体原因，请在导出任务中查看错误提示和筛选范围。',
  succeeded: '文件已生成，下载时仍须核验当前权限。',
  unknown: '缺少完整回执，请到导出任务核实。',
}
const receipt = exportJobType.extend({ state: z.enum(Record.keys(stateText)) })

// 限制在任务阶段和真实的资源登记结论内，不交付筛选、错误原文、审批编号、文件或下载链接。
function exportState(job: ExportJob): keyof typeof stateText {
  switch (job.status) {
    case 'succeeded':
      return job.stage === 'done' && job.resourceId && job.completedAt ? 'succeeded' : 'unknown'
    case 'failed':
      if (job.stage === 'cancelled') {
        return 'cancelled'
      }
      return job.errorCode === 'APPROVAL_REJECTED' ? 'rejected' : 'failed'
    case 'running':
    case 'pending':
      switch (job.stage) {
        case 'prepare':
          return 'pending'
        case 'approval':
          return 'approval'
        case 'publish':
          return 'publishing'
        case 'cancelled':
        case 'done':
          return 'unknown'
      }
  }
}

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
 * exports 切片对 AI 助手的贡献：页面、任务创建和实时查账。
 * 读权限按目标 `jobType` 收窄到对应业务读权限，避免仅凭 `export:read` 越权导出其他业务数据。
 */
export function createAiCapabilities(): AiCapabilityContribution {
  return {
    pages: [{ pathname: '/system/exports', title: '导入导出', permission: 'export:read' }],
    readTools: [
      defineReadTool({
        name: 'getExportStatus',
        description: '按原问中唯一的导出任务 ID 核对进度，系统直接展示结果。',
        required: 'export:read',
        currentTurnOnly: true,
        shape: ExportJobIdInputSchema.shape,
        objectFields: ['jobType', 'state'],
        execute: ({ id }) =>
          getExportJobById(id).pipe(
            Effect.map((job) => ({ jobType: job.jobType, state: exportState(job) })),
          ),
        finalAnswer(result) {
          const check = receipt.safeParse(result).data
          if (!check) {
            return stateText.unknown
          }
          const labels = {
            users: '用户',
            dicts: '字典',
            audit_logs: '审计日志',
            login_logs: '登录日志',
            params: '参数',
          }
          return labels[check.jobType] + '导出任务' + stateText[check.state]
        },
      }),
    ],
    writeTools: [
      defineWriteTool({
        name: 'createExportJob',
        description: '创建数据导出任务。用户导出须明确全部或启停状态，受理后另查进度。',
        permission: 'export:create',
        readPermission: 'export:read',
        schema: CreateExportJobInputSchema,
        proposalSpec,
        confirmationScope(actor, args) {
          const { jobType } = exportJobType.parse(args)
          return jobType === 'dicts' || jobType === 'params'
            ? undefined
            : exportScope(actor, jobType)
        },
        readPermissions: (args) => {
          const parsed = exportJobType.safeParse(args)
          return parsed.success
            ? ['export:read', EXPORT_JOB_READ_PERMISSION[parsed.data.jobType]]
            : null
        },
        buildProposal: (input, _rawArgs, options) =>
          requireTransferFormat(input.format).pipe(
            Effect.map(() =>
              createPreview(
                '创建数据导出任务',
                'export_job',
                null,
                input,
                options.redactFields,
                proposalSpec,
              ),
            ),
          ),
        execute: (input) => createExportJob(input),
      }),
    ],
  }
}
