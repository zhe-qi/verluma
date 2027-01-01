// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

import { aiComments } from './schema/ai.comments.ts'
import { approvalNotificationsComments } from './schema/approvals-notifications.comments.ts'
import { approvalsComments } from './schema/approvals.comments.ts'
import { auditLogsComments } from './schema/audit-logs.comments.ts'
import { authComments } from './schema/auth.comments.ts'
import { memoryComments } from './schema/context-engine-memory.comments.ts'
import { contextEngineComments } from './schema/context-engine.comments.ts'
import { dashboardComments } from './schema/dashboard.comments.ts'
import { departmentsComments } from './schema/departments.comments.ts'
import { dictsComments } from './schema/dicts.comments.ts'
import { enterpriseIdentityComments } from './schema/enterprise-identity.comments.ts'
import { enumComments } from './schema/enums.comments.ts'
import { exportsComments } from './schema/exports.comments.ts'
import { externalComments } from './schema/external.comments.ts'
import { idempotencyComments } from './schema/idempotency.comments.ts'
import { importsComments } from './schema/imports.comments.ts'
import { legacySessionComments } from './schema/legacy-sessions.comments.ts'
import { noticesComments } from './schema/notices.comments.ts'
import { notificationsComments } from './schema/notifications.comments.ts'
import { outboxComments } from './schema/outbox.comments.ts'
import { paramsComments } from './schema/params.comments.ts'
import { proposalsComments } from './schema/proposals.comments.ts'
import { resourcesComments } from './schema/resources.comments.ts'
import { rlsOptInComments } from './schema/rls-opt-in.comments.ts'
import { rolesComments } from './schema/roles.comments.ts'
import { stateComments } from './schema/state.comments.ts'
import { webhooksComments } from './schema/webhooks.comments.ts'

export const commentDescriptors = [
  ...aiComments,
  ...approvalNotificationsComments,
  ...approvalsComments,
  ...auditLogsComments,
  ...authComments,
  ...memoryComments,
  ...contextEngineComments,
  ...dashboardComments,
  ...departmentsComments,
  ...dictsComments,
  ...enterpriseIdentityComments,
  ...enumComments,
  ...exportsComments,
  ...externalComments,
  ...idempotencyComments,
  ...importsComments,
  ...legacySessionComments,
  ...noticesComments,
  ...notificationsComments,
  ...outboxComments,
  ...paramsComments,
  ...proposalsComments,
  ...resourcesComments,
  ...rlsOptInComments,
  ...rolesComments,
  ...stateComments,
  ...webhooksComments,
] as const
