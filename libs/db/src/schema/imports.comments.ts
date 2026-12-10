import { ImportJobSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { importJobs } from './imports.ts'

export const importsComments = [
  describeTable(importJobs, {
    table: '异步数据导入任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ImportJobSchema.omit({ validatedRows: true })),
      validation: '提交时确认的文件指纹、通过行索引及行级校验结果，历史任务为空',
      sourceResourceId: '关联的导入源文件资源 ID（源文件清理删除后置空）',
      sourceEtag: '创建任务预检时绑定的源文件 ETag（Worker 读取时强校验防替换）',
      sourceVersionId: '创建任务预检时绑定的 S3 对象 VersionId（可选不可变版本标识）',
    },
  }),
] as const
