import { ExportJobSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { exportJobs } from './exports.ts'

export const exportsComments = [
  describeTable(exportJobs, {
    table: '异步数据导出任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ExportJobSchema.omit({ columns: true })),
      source: '导出任务调用来源（admin / a2a）',
    },
  }),
] as const
