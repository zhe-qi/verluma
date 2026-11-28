import {
  ConfirmUploadInputSchema,
  DictItemSchema,
  DictTypeSchema,
  ParamSchema,
  ResourceSchema,
} from '@verluma/contract'
import { describeTable, extractSchemaComment, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { dictItems, dictTypes, params, resources } from './platform.ts'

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
      etag: extractSchemaComment(ConfirmUploadInputSchema.shape.etag),
      ownerId: '上传人用户 ID',
      departmentId: '归属部门 ID',
    },
  }),
] as const
