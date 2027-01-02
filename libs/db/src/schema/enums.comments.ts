import {
  DataScopeTypeSchema,
  LoginLogEventSchema,
  LoginLogStatusSchema,
  NoticeStatusSchema,
  NoticeTargetScopeSchema,
  NoticeTypeSchema,
  NotificationCategorySchema,
  ParamValueTypeSchema,
  RecordStatusSchema,
  ResourceUploadStatusSchema,
  ResourceVisibilitySchema,
  WebhookEventStatusSchema,
} from '@verluma/contract/enums'
import { describeEnum, extractSchemaComment } from '@verluma/db-comments'

import {
  dataScopeTypeEnum,
  idempotencyStatusEnum,
  loginLogEventEnum,
  loginLogStatusEnum,
  noticeStatusEnum,
  noticeTargetScopeEnum,
  noticeTypeEnum,
  notificationCategoryEnum,
  paramValueTypeEnum,
  recordStatusEnum,
  resourceUploadStatusEnum,
  resourceVisibilityEnum,
  webhookEventStatusEnum,
} from './enums.ts'

export const enumComments = [
  describeEnum(recordStatusEnum, extractSchemaComment(RecordStatusSchema)),
  describeEnum(paramValueTypeEnum, extractSchemaComment(ParamValueTypeSchema)),
  describeEnum(dataScopeTypeEnum, extractSchemaComment(DataScopeTypeSchema)),
  describeEnum(resourceVisibilityEnum, extractSchemaComment(ResourceVisibilitySchema)),
  describeEnum(resourceUploadStatusEnum, extractSchemaComment(ResourceUploadStatusSchema)),
  describeEnum(webhookEventStatusEnum, extractSchemaComment(WebhookEventStatusSchema)),
  describeEnum(idempotencyStatusEnum, '写操作幂等键三态枚举（in_flight / succeeded / failed）'),
  describeEnum(loginLogEventEnum, extractSchemaComment(LoginLogEventSchema)),
  describeEnum(loginLogStatusEnum, extractSchemaComment(LoginLogStatusSchema)),
  describeEnum(noticeTypeEnum, extractSchemaComment(NoticeTypeSchema)),
  describeEnum(noticeStatusEnum, extractSchemaComment(NoticeStatusSchema)),
  describeEnum(noticeTargetScopeEnum, extractSchemaComment(NoticeTargetScopeSchema)),
  describeEnum(notificationCategoryEnum, extractSchemaComment(NotificationCategorySchema)),
] as const
