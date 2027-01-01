import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema, UuidSchema } from '#core/primitives'

import {
  CreateNoticeInputSchema,
  ListNoticesInputSchema,
  ListNoticesOutputSchema,
  NoticeDetailSchema,
  NoticeIdInputSchema,
  NoticeSchema,
  PublishNoticeInputSchema,
  UpdateNoticeInputSchema,
} from './schema.ts'

const noticeCreateErrors = pickOrpcErrors([
  'UNPROCESSABLE_ENTITY',
  'CONFLICT',
  'IDEMPOTENCY_KEY_MISMATCH',
  'IDEMPOTENCY_IN_FLIGHT',
])
const noticeUpdateErrors = pickOrpcErrors([
  'STATE_TRANSITION_CONFLICT',
  'UNPROCESSABLE_ENTITY',
  'OPTIMISTIC_LOCK_CONFLICT',
])
const noticePublishErrors = pickOrpcErrors([
  'STATE_TRANSITION_CONFLICT',
  'UNPROCESSABLE_ENTITY',
  'OPTIMISTIC_LOCK_CONFLICT',
])
const noticeTransitionErrors = pickOrpcErrors(['STATE_TRANSITION_CONFLICT'])

export const contract = {
  list: adminProcedure('notice:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notices',
        summary: '分页查询系统公告列表与已读人数统计',
        tags: ['通知公告'],
      }),
    )
    .input(ListNoticesInputSchema)
    .output(ListNoticesOutputSchema),

  getById: adminProcedure('notice:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/notices/{id}',
        summary: '按 ID 获取系统公告详情与已读统计',
        tags: ['通知公告'],
      }),
    )
    .input(NoticeIdInputSchema)
    .output(NoticeDetailSchema),

  create: audited(
    adminProcedure('notice:write')
      .errors(noticeCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/notices',
          summary: '创建系统公告（默认草稿，可选择立即发布）',
          tags: ['通知公告'],
          successStatus: 201,
        }),
      )
      .input(
        CreateNoticeInputSchema.safeExtend({
          operationId: UuidSchema.optional().describe('人工保存本次草稿的稳定操作号'),
          runId: UuidSchema.optional().describe('已确认本次提交的表单任务'),
        })
          .refine((input) => !input.runId || !!input.operationId, '任务提交必须指定操作号')
          .refine((input) => !input.operationId || !input.publishNow, '带操作号的保存仅可创建草稿'),
      )
      .output(NoticeSchema),
  ),

  update: audited(
    adminProcedure('notice:write')
      .errors(noticeUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/notices/{id}',
          summary: '局部更新草稿状态的系统公告（非草稿返回 409）',
          tags: ['通知公告'],
        }),
      )
      .input(UpdateNoticeInputSchema)
      .output(NoticeSchema),
  ),

  publish: audited(
    adminProcedure('notice:write')
      .errors(noticePublishErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/notices/{id}/publish',
          summary: '发布草稿公告（draft -> published 原子跃迁并推送 SSE 刷新提示）',
          tags: ['通知公告'],
        }),
      )
      .input(PublishNoticeInputSchema)
      .output(NoticeSchema),
  ),

  revoke: audited(
    adminProcedure('notice:write')
      .errors(noticeTransitionErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/notices/{id}/revoke',
          summary: '撤回已发布公告（published -> revoked 原子跃迁）',
          tags: ['通知公告'],
        }),
      )
      .input(NoticeIdInputSchema)
      .output(NoticeSchema),
  ),

  remove: audited(
    adminProcedure('notice:write')
      .errors(noticeTransitionErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/notices/{id}',
          summary: '软删除草稿或已撤回状态的系统公告（已发布公告需先撤回）',
          tags: ['通知公告'],
        }),
      )
      .input(NoticeIdInputSchema)
      .output(DeleteResultSchema),
  ),
}
