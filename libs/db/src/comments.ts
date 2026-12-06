import { aiComments } from './schema/ai.comments.ts'
import { authComments } from './schema/auth.comments.ts'
import { enumComments } from './schema/enums.comments.ts'
import { noticesComments } from './schema/notices.comments.ts'
import { opsComments } from './schema/ops.comments.ts'
import { orgComments } from './schema/org.comments.ts'
import { platformComments } from './schema/platform.comments.ts'
import { rlsOptInComments } from './schema/rls-opt-in.comments.ts'

/**
 * 全库表、列与枚举的简体中文元数据注释聚合入口，供 `verluma-db-comments` CLI 增量同步至 PostgreSQL `pg_description`。
 * 各业务域注释就近维护在 `schema/*.comments.ts` 中，新增表时在对应域补充并接入此处。
 */
export const commentDescriptors = [
  ...enumComments,
  ...orgComments,
  ...authComments,
  ...platformComments,
  ...noticesComments,
  ...opsComments,
  ...aiComments,
  ...rlsOptInComments,
] as const
