import { audited } from '#core/audit'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ListSessionsInputSchema,
  ListSessionsOutputSchema,
  RevokeSessionInputSchema,
  RevokeSessionOutputSchema,
} from './schema.ts'

export const adminSessionsContract = {
  list: adminProcedure('session:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/sessions',
        summary: '分页查询当前在线登录会话（含设备 UA 与客户端 IP）',
        tags: ['安全治理'],
      }),
    )
    .input(ListSessionsInputSchema)
    .output(ListSessionsOutputSchema),

  revoke: audited(
    adminProcedure('session:revoke')
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/sessions/{id}',
          summary: '强制踢出指定在线会话并记录审计日志',
          tags: ['安全治理'],
        }),
      )
      .input(RevokeSessionInputSchema)
      .output(RevokeSessionOutputSchema),
  ),
}
