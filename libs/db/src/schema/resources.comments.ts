import { ConfirmUploadInputSchema, ResourceSchema } from '@verluma/contract'
import { ResourcePurposeSchema } from '@verluma/contract/enums'
import { describeTable, extractSchemaComment, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { resources, storageDeleteQueue, storageMultipartUploads } from './resources.ts'

export const resourcesComments = [
  describeTable(storageMultipartUploads, {
    table: '独立分段上传回收凭据，首段上传前登记，禁止作为文件签发',
    columns: {
      id: baseColumnComments.id,
      objectKey: '受控暂存对象键',
      uploadId: '对象存储返回的分段上传标识',
      nextRetryAt: '允许尝试中止上传的时间（UTC）',
      createdAt: baseColumnComments.createdAt,
    },
  }),
  describeTable(resources, {
    table: '对象存储文件资源表（S3 直传与私有下载双预签名底座）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(ResourceSchema),
      purpose: extractSchemaComment(ResourcePurposeSchema),
      extra: '所属模块写入的文件扩展属性，仅保存描述性元数据',
      etag: extractSchemaComment(ConfirmUploadInputSchema.shape.etag),
      versionId: '对象存储不可变版本标识（S3 VersionId）',
      ownerId: '上传人用户 ID',
      departmentId: '创建资源时的归属部门 ID 快照',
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
