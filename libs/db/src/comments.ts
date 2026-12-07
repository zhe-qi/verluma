import { aiComments } from './schema/ai.comments.ts'
import { auditLogsComments } from './schema/audit-logs.comments.ts'
import { authComments } from './schema/auth.comments.ts'
import { departmentsComments } from './schema/departments.comments.ts'
import { dictsComments } from './schema/dicts.comments.ts'
import { enumComments } from './schema/enums.comments.ts'
import { exportsComments } from './schema/exports.comments.ts'
import { idempotencyComments } from './schema/idempotency.comments.ts'
import { importsComments } from './schema/imports.comments.ts'
import { noticesComments } from './schema/notices.comments.ts'
import { notificationsComments } from './schema/notifications.comments.ts'
import { paramsComments } from './schema/params.comments.ts'
import { resourcesComments } from './schema/resources.comments.ts'
import { rlsOptInComments } from './schema/rls-opt-in.comments.ts'
import { rolesComments } from './schema/roles.comments.ts'
import { webhooksComments } from './schema/webhooks.comments.ts'

/**
 * 全库表、列与枚举的简体中文元数据注释聚合入口，供 `verluma-db-comments` CLI 增量同步至 PostgreSQL `pg_description`。
 * 各业务域注释就近维护在 `schema/*.comments.ts` 中，新增表时在对应域补充并接入此处。
 */
export const commentDescriptors = [
  ...enumComments,
  ...aiComments,
  ...auditLogsComments,
  ...authComments,
  ...departmentsComments,
  ...dictsComments,
  ...exportsComments,
  ...idempotencyComments,
  ...importsComments,
  ...noticesComments,
  ...notificationsComments,
  ...paramsComments,
  ...resourcesComments,
  ...rlsOptInComments,
  ...rolesComments,
  ...webhooksComments,
] as const
