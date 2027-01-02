import { ImportJobSchema } from '@verluma/contract'
import { ImportJobStatusSchema } from '@verluma/contract/enums'
import {
  describeEnum,
  extractSchemaComment,
  describeTable,
  extractSchemaComments,
} from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { importJobStatusEnum, importJobs, importRecords, importAttempts } from './imports.ts'

export const importsComments = [
  describeEnum(importJobStatusEnum, extractSchemaComment(ImportJobStatusSchema)),
  describeTable(importJobs, {
    table: '异步数据导入任务表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ImportJobSchema, { omit: ['columnOrder'] }),
      recordsPrunedAt: '终态明细已裁剪时间，保留当前预检的问题行',
      retiredValidation: '停用列，保留历史记录',
      sourceObjectKey: '上传凭证绑定的源对象键',
      sourceSize: '上传凭证绑定的字节数',
      protocolVersion: '导入任务协议版本',
      policy: '提交时冻结的安全和业务预算',
      snapshot: '私有快照的对象标识、长度、版本与完整文件摘要',
      confirmationDigest: '绑定源版本、规则、快照与预检通过集合的摘要',
      confirmedAt: '发起人确认通过集合的时间',
      queuedAt: '本阶段首次提交到发件箱时间',
      runId: '当前调度执行标识',
      attemptId: '当前领取记录标识',
      sourceResourceId: '关联的导入源文件资源 ID（源文件清理删除后置空）',
      sourceEtag: '创建任务预检时绑定的源文件 ETag（Worker 读取时强校验防替换）',
      sourceVersionId: '创建任务预检时绑定的 S3 对象 VersionId（可选不可变版本标识）',
    },
  }),
  describeTable(importRecords, {
    table: '导入记录的预检与逐行提交结果',
    columns: {
      ...baseColumnComments,
      jobId: '导入任务标识',
      validationId: '绑定源版本的预检执行标识',
      sheet: '工作表标识',
      ordinal: '从一开始的数据记录序号',
      line: '文件中的物理起始行号',
      usernameKey: '用户名去重摘要',
      emailKey: '邮箱去重摘要',
      accepted: '是否属于本次预检通过集合',
      committed: '是否已提交本条处理结果',
      field: '问题所在字段',
      code: '问题码',
      reason: '脱敏问题说明',
    },
  }),
  describeTable(importAttempts, {
    table: '导入阶段执行历史与待回收对象',
    columns: {
      ...baseColumnComments,
      jobId: '导入任务标识',
      stage: '执行阶段',
      runId: '调度执行标识',
      queuedAt: '本阶段首次入队时间',
      objectKey: '本次执行独占的私有对象键',
      errorCode: '脱敏错误码',
      endedAt: '执行结束时间',
    },
  }),
] as const
