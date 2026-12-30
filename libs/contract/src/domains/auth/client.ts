import { clientProcedure, contractRoute } from '#core/meta'

import { AuthMeOutputSchema } from './schema.ts'

export const contract = {
  me: clientProcedure('self', { freshIdentity: true, allowDuringAccountSetup: true })
    .meta(
      contractRoute({
        method: 'GET',
        path: '/auth/me',
        summary: '获取当前登录用户资料、部门与权限信息',
        tags: ['认证'],
      }),
    )
    .output(AuthMeOutputSchema),
}
