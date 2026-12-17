import { z } from 'zod'

import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  KeywordQuerySchema,
  LoginLogEventSchema,
  LoginLogStatusSchema,
  MAX_PAGE,
  NoticeStatusSchema,
  NoticeTypeSchema,
  RecordStatusSchema,
  SortOrderSchema,
  USER_SORT_BY,
  UuidSchema,
  WebhookEventStatusSchema,
  type RecordStatus,
} from '@verluma/contract'

// 路由可以同时携带详情链接。逐项校验，避免一个失效字段清空其余筛选或进入查询。
const listSearchSchema = z.object({
  page: z.int().min(1).max(MAX_PAGE).catch(DEFAULT_PAGE),
  pageSize: z
    .int()
    .refine((size) => [10, 20, 50, 100].includes(size))
    .catch(DEFAULT_PAGE_SIZE),
  keyword: KeywordQuerySchema.catch(undefined),
  sortBy: z.enum(USER_SORT_BY).extract(['name', 'createdAt']).optional().catch(undefined),
  sortOrder: SortOrderSchema.optional().catch(undefined),
  status: RecordStatusSchema.optional().catch(undefined),
  departmentId: UuidSchema.optional().catch(undefined),
  view: z.literal('all').optional().catch(undefined),
  tab: z.literal('login').optional().catch(undefined),
  eventType: LoginLogEventSchema.optional().catch(undefined),
  loginStatus: LoginLogStatusSchema.optional().catch(undefined),
  noticeType: NoticeTypeSchema.optional().catch(undefined),
  noticeStatus: NoticeStatusSchema.optional().catch(undefined),
  provider: z.string().trim().min(1).max(64).optional().catch(undefined),
  webhookStatus: WebhookEventStatusSchema.optional().catch(undefined),
})

// 附加字段由详情抽屉单独校验，路由保留它们以支持分享链接。
export const validateListSearch = listSearchSchema
  .partial()
  .extend({ detailId: UuidSchema.optional().catch(undefined) })

export interface ListDefaults {
  readonly status?: RecordStatus
  readonly departmentId?: string
}

export function readListSearch(search: unknown, defaults?: ListDefaults) {
  const values = listSearchSchema.safeParse(search).data ?? listSearchSchema.parse({})
  // 清空默认视图时显式记录“全部”，刷新不能重新套用本地默认筛选。
  const useDefault =
    !values.view && values.keyword === undefined && !values.status && !values.departmentId
  return {
    ...values,
    keyword: values.keyword || undefined,
    status: useDefault ? defaults?.status : values.status,
    departmentId: useDefault ? defaults?.departmentId : values.departmentId,
  }
}

export function listPageInput({ page, pageSize, keyword }: ReturnType<typeof readListSearch>) {
  return { page, pageSize, ...(keyword ? { keyword } : {}) }
}

export function usersPageInput(
  filters: ReturnType<typeof readListSearch>,
  departmentsInstalled: boolean,
) {
  const { status, departmentId, sortBy, sortOrder } = filters
  return {
    ...listPageInput(filters),
    ...(status ? { status } : {}),
    ...(departmentsInstalled && departmentId ? { departmentId } : {}),
    ...(sortBy ? { sortBy, sortOrder: sortOrder ?? ('desc' as const) } : {}),
  }
}
