import { ExportJobSchema } from '@verluma/contract'
import {
  ExportJobStatusSchema,
  ExportJobSourceSchema,
  ExportFileFormatSchema,
} from '@verluma/contract/enums'
import {
  describeEnum,
  extractSchemaComment,
  describeTable,
  extractSchemaComments,
} from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import {
  exportJobStatusEnum,
  exportJobSourceEnum,
  exportFileFormatEnum,
  exportJobs,
  exportRecords,
  exportAttempts,
} from './exports.ts'

export const exportsComments = [
  describeEnum(exportJobStatusEnum, extractSchemaComment(ExportJobStatusSchema)),
  describeEnum(exportJobSourceEnum, extractSchemaComment(ExportJobSourceSchema)),
  describeEnum(exportFileFormatEnum, extractSchemaComment(ExportFileFormatSchema)),
  describeTable(exportJobs, {
    table: '异步数据导出任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ExportJobSchema.omit({ columns: true })),
      protocolVersion: '任务协议版本',
      attemptId: '当前领取标识',
      runId: 'Hatchet 执行编号',
      policy: '冻结的格式与安全预算',
      snapshotExpiresAt: '快照最晚使用时间',
      snapshotDigest: '按列顺序和行序计算的文件内容摘要',
      headers: '冻结的授权列标题',
      approvalId: '当前绑定的审批实例编号',
      source: '导出任务调用来源（admin / a2a）',
    },
  }),
  describeTable(exportRecords, {
    table: '仅保留授权投影的导出快照',
    columns: { jobId: '导出任务编号', ordinal: '快照行序号', cells: '按授权列顺序保存的脱敏值' },
  }),
  describeTable(exportAttempts, {
    table: '导出领取和暂存对象记录',
    columns: {
      ...baseColumnComments,
      jobId: '导出任务编号',
      runId: '调度执行编号',
      objectKey: '本次尝试专属的暂存对象键',
      endedAt: '尝试结束时间',
      outcome: '执行结果或失败原因码',
    },
  }),
] as const
