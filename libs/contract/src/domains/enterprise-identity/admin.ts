import { z } from 'zod'

import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ApproveRecoveryInputSchema,
  ConfirmEnterpriseInputSchema,
  EnterpriseHistorySchema,
  EnterpriseInspectionSchema,
  HistoryEnterpriseInputSchema,
  InspectEnterpriseInputSchema,
  ResumeEnterpriseInputSchema,
  ReconcileEnterpriseInputSchema,
  EnterpriseApplicationSchema,
  EnterpriseConnectorSchema,
  EnterpriseStatusSchema,
  EnterpriseSyncResultSchema,
  PreviewEnterpriseInputSchema,
} from './schema.ts'

const tags = ['企业身份']
const conflict = pickOrpcErrors(['CONFLICT'])
export const contract = {
  status: adminProcedure('user:write')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/enterprise-identity',
        summary: '查看已配置应用和连接器最近核对结果',
        tags,
      }),
    )
    .input(z.strictObject({}))
    .output(EnterpriseStatusSchema),
  approveRecovery: audited(
    adminProcedure('user:write', { stepUp: 'mfa' })
      .errors(conflict)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/enterprise-identity/{id}/recover-factor',
          summary: '复核在职身份并批准限时验证器换绑申请',
          tags,
        }),
      )
      .input(ApproveRecoveryInputSchema)
      .output(z.strictObject({ ok: z.literal(true) })),
    { resource: 'user', action: 'enterprise:recover-factor' },
  ),
  connect: audited(
    adminProcedure('user:write', { stepUp: 'always' })
      .errors(pickOrpcErrors(['UNIQUE_VIOLATION']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/enterprise-identity',
          summary: '使用服务端预置凭证建立企业连接',
          tags,
        }),
      )
      .input(EnterpriseApplicationSchema)
      .output(EnterpriseConnectorSchema),
    { resource: 'enterprise_connector', action: 'enterprise:connect' },
  ),
  rotate: audited(
    adminProcedure('user:write', { stepUp: 'always' })
      .meta(
        contractRoute({
          method: 'POST',
          path: '/enterprise-identity/{id}/rotate',
          summary: '用服务端预置的同一应用凭证和当前密钥完整替换原凭证',
          tags,
        }),
      )
      .input(EnterpriseConnectorSchema)
      .output(EnterpriseConnectorSchema),
    { resource: 'enterprise_connector', action: 'enterprise:rotate' },
  ),
  inspect: adminProcedure('user:write')
    .errors(conflict)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/enterprise-identity/{id}/inspect',
        summary: '探测通讯录可见范围和指定角色权限，不保存变更',
        tags,
      }),
    )
    .input(InspectEnterpriseInputSchema)
    .output(EnterpriseInspectionSchema),
  history: adminProcedure('user:write')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/enterprise-identity/{id}/history',
        summary: '按版本倒序查看同步记录、进度和异常',
        tags,
      }),
    )
    .input(HistoryEnterpriseInputSchema)
    .output(EnterpriseHistorySchema),
  resume: adminProcedure('user:write', { stepUp: 'always' })
    .errors(conflict)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/enterprise-identity/{id}/resume',
        summary: '复验后从最后已提交批次恢复，来源变化时要求重新预览',
        tags,
      }),
    )
    .input(ResumeEnterpriseInputSchema)
    .output(EnterpriseSyncResultSchema),
  preview: adminProcedure('user:write')
    .errors(conflict)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/enterprise-identity/{id}/preview',
        summary: '重新读取通讯录并预览任职和授权差异',
        tags,
      }),
    )
    .input(PreviewEnterpriseInputSchema)
    .output(EnterpriseSyncResultSchema),
  // 同步服务在核对可信租户、连接器和预览摘要后统一核销一次性复验凭证。
  confirm: adminProcedure('user:write')
    .errors(pickOrpcErrors(['CONFLICT', 'STEP_UP_REQUIRED']))
    .meta(
      contractRoute({
        method: 'POST',
        path: '/enterprise-identity/{id}/confirm',
        summary: '一次性复验并确认预览，数据变化时拒绝写入',
        tags,
      }),
    )
    .input(ConfirmEnterpriseInputSchema)
    .output(EnterpriseSyncResultSchema),
  reconcile: adminProcedure('user:write', { stepUp: 'always' })
    .errors(conflict)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/enterprise-identity/{id}/reconcile',
        summary: '按照最近确认的映射手动核对企业通讯录',
        tags,
      }),
    )
    .input(ReconcileEnterpriseInputSchema)
    .output(EnterpriseSyncResultSchema),
}
