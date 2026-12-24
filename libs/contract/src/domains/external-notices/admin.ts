import { adminProcedure, contractRoute } from '#core/meta'

import { NoticeHandoffSchema, OpenNoticeHandoffSchema } from './schema.ts'

export const contract = {
  open: adminProcedure('notice:write')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/external/notices/handoffs/open',
        summary: '核对并打开外部公告草稿交接',
        tags: ['公告草稿管理'],
      }),
    )
    .input(OpenNoticeHandoffSchema)
    .output(NoticeHandoffSchema),
}
