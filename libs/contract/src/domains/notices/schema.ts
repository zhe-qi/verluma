import { z } from 'zod'

import { createOffsetPageSchema, createOffsetQuerySchema } from '#core/pagination'
import {
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  UuidSchema,
  entityBaseFields,
  hasProvidedField,
  nullableField,
  patchField,
} from '#core/primitives'
import { NoticeStatusSchema, NoticeTargetScopeSchema, NoticeTypeSchema } from '#enums'

const noticeFields = {
  title: NonEmptyStringSchema.max(200).meta({ description: '公告标题' }),
  content: NonEmptyStringSchema.max(20_000).meta({
    description: '公告正文（支持纯文本或 Markdown）',
  }),
  noticeType: NoticeTypeSchema.meta({ description: '公告类型' }),
  status: NoticeStatusSchema.meta({ description: '公告发布状态' }),
  targetScope: NoticeTargetScopeSchema.meta({ description: '公告受众范围' }),
  targetDepartmentIds: z.array(UuidSchema).max(200).meta({
    description: '定向可见部门 ID 列表（仅 targetScope=departments 时生效）',
  }),
  targetRoleIds: z.array(UuidSchema).max(200).meta({
    description: '定向可见角色 ID 列表（仅 targetScope=roles 时生效）',
  }),
  isPinned: z.boolean().meta({ description: '是否置顶展示' }),
  publishedAt: nullableField(IsoDateTimeSchema.meta({ description: '发布时间（UTC）' })),
  revokedAt: nullableField(IsoDateTimeSchema.meta({ description: '撤回时间（UTC）' })),
  publisherId: nullableField(UuidSchema.meta({ description: '发布人用户 ID' })),
} as const

export const NoticeSchema = z.object({
  ...entityBaseFields,
  ...noticeFields,
  publisherName: nullableField(z.string().meta({ description: '发布人姓名' })),
  readCount: z.int().min(0).meta({ description: '已读人数统计' }),
})
export type Notice = z.infer<typeof NoticeSchema>

export const NoticeSummarySchema = NoticeSchema.omit({ content: true })
export type NoticeSummary = z.infer<typeof NoticeSummarySchema>

export const NOTICE_SORT_BY = ['createdAt', 'updatedAt', 'publishedAt', 'title'] as const

export const ListNoticesInputSchema = createOffsetQuerySchema(NOTICE_SORT_BY, {
  sortBy: 'createdAt',
  sortOrder: 'desc',
}).extend({
  noticeType: NoticeTypeSchema.optional().meta({ description: '按公告类型筛选' }),
  status: NoticeStatusSchema.optional().meta({ description: '按公告状态筛选' }),
})
export type ListNoticesInput = z.infer<typeof ListNoticesInputSchema>

export const ListNoticesOutputSchema = createOffsetPageSchema(NoticeSummarySchema).extend({
  approvalRequired: z.boolean().meta({ description: '发布公告是否需要审批' }),
})
export type ListNoticesOutput = z.infer<typeof ListNoticesOutputSchema>

export const NoticeIdInputSchema = z.object({
  id: UuidSchema.meta({ description: '公告 ID' }),
})

export const NoticeVersionSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const PublishNoticeInputSchema = NoticeIdInputSchema.extend({
  expectedVersion: NoticeVersionSchema.meta({ description: '确认发布时预览的公告版本' }),
})
export const NoticeDetailSchema = NoticeSchema.extend({
  version: NoticeVersionSchema.meta({ description: '编辑时用于并发校验的公告版本' }),
})
export type NoticeDetail = z.infer<typeof NoticeDetailSchema>

/**
 * 未附加跨字段 refine 的创建公告基础 Schema：
 * 供前端表单通过 `.pick()` / `.omit()` / `.extend()` 派生校验规则，规避 Zod v4 对 refined schema 的限制。
 */
export const CreateNoticeBaseSchema = z.object({
  title: noticeFields.title,
  content: noticeFields.content,
  noticeType: noticeFields.noticeType.default('announcement'),
  targetScope: noticeFields.targetScope.default('all'),
  targetDepartmentIds: noticeFields.targetDepartmentIds.default([]),
  targetRoleIds: noticeFields.targetRoleIds.default([]),
  isPinned: noticeFields.isPinned.default(false),
  publishNow: z.boolean().default(false).meta({ description: '创建后是否立即发布' }),
})

export const CreateNoticeInputSchema = CreateNoticeBaseSchema.refine(
  (data) => data.targetScope !== 'departments' || data.targetDepartmentIds.length > 0,
  {
    message: '按部门定向发布时至少需要选择一个目标部门',
    path: ['targetDepartmentIds'],
  },
).refine((data) => data.targetScope !== 'roles' || data.targetRoleIds.length > 0, {
  message: '按角色定向发布时至少需要选择一个目标角色',
  path: ['targetRoleIds'],
})
export type CreateNoticeInput = z.infer<typeof CreateNoticeInputSchema>

/**
 * 公告 PATCH 可更新字段白名单（唯一真理源）：契约“至少一个有效字段”校验与 repo 局部更新载荷共用。
 */
export const NOTICE_PATCH_FIELDS = [
  'title',
  'content',
  'noticeType',
  'targetScope',
  'targetDepartmentIds',
  'targetRoleIds',
  'isPinned',
] as const

export const UpdateNoticeInputSchema = z
  .object({
    id: UuidSchema.meta({ description: '公告 ID' }),
    expectedVersion: NoticeVersionSchema.optional().meta({
      description: '打开草稿时取得的版本，已变更时拒绝覆盖',
    }),
    title: patchField(noticeFields.title),
    content: patchField(noticeFields.content),
    noticeType: patchField(noticeFields.noticeType),
    targetScope: patchField(noticeFields.targetScope),
    targetDepartmentIds: patchField(noticeFields.targetDepartmentIds),
    targetRoleIds: patchField(noticeFields.targetRoleIds),
    isPinned: patchField(noticeFields.isPinned),
  })
  .refine((data) => hasProvidedField(data, NOTICE_PATCH_FIELDS), {
    message: '更新请求至少需要提供一个有效字段',
  })
  .refine(
    (data) =>
      !(
        data.targetScope === 'departments' &&
        data.targetDepartmentIds !== undefined &&
        data.targetDepartmentIds.length === 0
      ),
    {
      message: '按部门定向发布时至少需要选择一个目标部门',
      path: ['targetDepartmentIds'],
    },
  )
  .refine(
    (data) =>
      !(
        data.targetScope === 'roles' &&
        data.targetRoleIds !== undefined &&
        data.targetRoleIds.length === 0
      ),
    {
      message: '按角色定向发布时至少需要选择一个目标角色',
      path: ['targetRoleIds'],
    },
  )
export type UpdateNoticeInput = z.infer<typeof UpdateNoticeInputSchema>
