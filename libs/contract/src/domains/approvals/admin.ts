import { z } from 'zod'

import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import * as schema from './schema.ts'

export const contract = {
  catalog: adminProcedure('approval:design')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/catalog',
        summary: '查询已接入的审批业务及条件字段',
        tags: ['审批'],
      }),
    )
    .input(z.object({}))
    .output(
      z.object({
        organizationLeader: z.boolean(),
        adapters: z.array(z.object({ businessType: z.string(), fields: z.array(z.string()) })),
      }),
    ),
  listDefinitions: adminProcedure('approval:design')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/definitions',
        summary: '流程定义列表',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalTableInputSchema)
    .output(schema.ApprovalDefinitionPageSchema),
  listPublished: adminProcedure('approval:start')
    .errors(pickOrpcErrors(['INVALID_CURSOR']))
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/published',
        summary: '可发起的流程',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalPageInputSchema)
    .output(schema.PublishedApprovalDefinitionPageSchema),
  getDefinition: adminProcedure('approval:design')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/definitions/{id}',
        summary: '流程草稿',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalIdSchema)
    .output(schema.ApprovalDefinitionSchema),
  saveDraft: audited(
    adminProcedure('approval:design')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/draft',
          summary: '保存流程草稿',
          tags: ['审批'],
        }),
      )
      .input(schema.SaveApprovalDraftSchema)
      .output(schema.ApprovalDefinitionSchema),
    { resource: 'approval_definition' },
  ),
  deleteDraft: audited(
    adminProcedure('approval:design')
      .errors(pickOrpcErrors(['NOT_FOUND', 'CONFLICT']))
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/approvals/definitions/{id}',
          summary: '删除从未发布的审批流程草稿',
          tags: ['审批'],
        }),
      )
      .input(schema.DeleteApprovalDraftSchema)
      .output(DeleteResultSchema),
    { resource: 'approval_definition' },
  ),
  publish: audited(
    adminProcedure('approval:design')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/definitions/{id}/publish',
          summary: '发布流程版本',
          tags: ['审批'],
        }),
      )
      .input(schema.PublishApprovalSchema)
      .output(schema.ApprovalVersionSchema),
    { resource: 'approval_definition' },
  ),
  setActive: audited(
    adminProcedure('approval:design')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/definitions/{id}/activation',
          summary: '启用或停用审批流程',
          tags: ['审批'],
        }),
      )
      .input(schema.SetApprovalActiveSchema)
      .output(schema.ApprovalDefinitionSchema),
    { resource: 'approval_definition' },
  ),
  listVersions: adminProcedure('approval:design')
    .errors(pickOrpcErrors(['INVALID_CURSOR']))
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/definitions/{id}/versions',
        summary: '历史发布版本',
        tags: ['审批'],
      }),
    )
    .input(schema.ListApprovalVersionsSchema)
    .output(schema.ApprovalVersionPageSchema),
  simulate: adminProcedure('approval:design')
    .errors(pickOrpcErrors(['UNPROCESSABLE_ENTITY']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/approvals/simulate',
        summary: '模拟审批路径',
        tags: ['审批'],
      }),
    )
    .input(schema.SimulateApprovalSchema)
    .output(schema.ApprovalSimulationSchema),
  start: audited(
    adminProcedure('approval:start')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/instances',
          summary: '发起审批',
          tags: ['审批'],
        }),
      )
      .input(schema.StartApprovalSchema)
      .output(schema.ApprovalIdSchema),
    { resource: 'approval_instance' },
  ),
  list: adminProcedure('approval:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/instances',
        summary: '审批中心列表',
        tags: ['审批'],
      }),
    )
    .input(schema.ListApprovalInstancesSchema)
    .output(schema.ApprovalInstancePageSchema),
  detail: adminProcedure('approval:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/instances/{id}',
        summary: '审批详情',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalIdSchema)
    .output(schema.ApprovalDetailSchema),
  vote: audited(
    adminProcedure('approval:vote')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/instances/{id}/vote',
          summary: '投票处理审批',
          tags: ['审批'],
        }),
      )
      .input(schema.ApprovalVoteSchema)
      .output(schema.ApprovalIdSchema),
    { resource: 'approval_instance' },
  ),
  withdraw: audited(
    adminProcedure('approval:read')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/instances/{id}/withdraw',
          summary: '撤回本人申请',
          tags: ['审批'],
        }),
      )
      .input(schema.ApprovalIdSchema)
      .output(schema.ApprovalIdSchema),
    { resource: 'approval_instance' },
  ),
  remind: audited(
    adminProcedure('approval:read')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/instances/{id}/remind',
          summary: '提醒当前审批人',
          tags: ['审批'],
        }),
      )
      .input(schema.ApprovalNodeIdSchema)
      .output(schema.ApprovalIdSchema),
    { resource: 'approval_instance' },
  ),
  retry: audited(
    adminProcedure('approval:retry')
      .errors(pickOrpcErrors(['CONFLICT', 'UNPROCESSABLE_ENTITY', 'UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/approvals/instances/{id}/retry',
          summary: '重试审批结果执行',
          tags: ['审批'],
        }),
      )
      .input(schema.ApprovalIdSchema)
      .output(schema.ApprovalIdSchema),
    { resource: 'approval_instance' },
  ),
  listNotifications: adminProcedure('self')
    .errors(pickOrpcErrors(['INVALID_CURSOR']))
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/notifications',
        summary: '个人审批通知',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalNotificationsInputSchema)
    .output(schema.ApprovalNotificationsPageSchema),
  readNotification: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/approvals/notifications/{id}/read',
        summary: '审批通知标为已读',
        tags: ['审批'],
      }),
    )
    .input(schema.ApprovalIdSchema)
    .output(schema.ApprovalIdSchema),
  counts: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/approvals/counts',
        summary: '个人审批未读与待办数',
        tags: ['审批'],
      }),
    )
    .input(z.object({}))
    .output(schema.ApprovalCountsSchema),
}
