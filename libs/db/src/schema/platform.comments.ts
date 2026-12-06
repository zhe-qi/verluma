import {
  ConfirmUploadInputSchema,
  DictItemSchema,
  DictTypeSchema,
  ParamSchema,
  ResourceSchema,
} from '@verluma/contract'
import { describeTable, extractSchemaComment, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { dictItems, dictTypes, params, resources, storageDeleteQueue } from './platform.ts'

export const platformComments = [
  describeTable(dictTypes, {
    table: '系统字典类型表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DictTypeSchema),
    },
  }),

  describeTable(dictItems, {
    table: '系统字典项明细表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DictItemSchema, { omit: ['dictCode'] }),
    },
  }),

  describeTable(params, {
    table: '系统配置参数表',
    columns: {
      ...baseColumnComments,
      ...extractSchemaComments(ParamSchema),
    },
  }),

  describeTable(resources, {
    table: '对象存储文件资源表（S3 直传与私有下载双预签名底座）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(ResourceSchema),
      purpose:
        '资源业务用途（general / avatar / export_artifact / import_source / import_error_report）',
      etag: extractSchemaComment(ConfirmUploadInputSchema.shape.etag),
      versionId: '对象存储不可变版本标识（S3 VersionId）',
      ownerId: '上传人用户 ID',
      departmentId: '归属部门 ID',
    },
  }),

  describeTable(storageDeleteQueue, {
    table: '对象存储待删除重试队列（持久化 S3 回收依据）',
    columns: {
      id: baseColumnComments.id,
      objectKey: '待删除的 S3 对象存储键',
      reason: '入队回收原因标识（如 resource_deleted / import_source_cleanup / orphan_pending）',
      resourceId: '关联的文件资源 ID（不设外键，允许资源行先行物理删除）',
      attempts: '累计删除重试次数',
      nextRetryAt: '下一次允许重试删除的时间（UTC）',
      lastError: '最近一次删除失败的脱敏错误说明',
      createdAt: baseColumnComments.createdAt,
      updatedAt: baseColumnComments.updatedAt,
    },
  }),
] as const
