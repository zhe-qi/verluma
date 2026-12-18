import { adminProcedure, contractRoute } from '#core/meta'

import { DictHandoffSchema, OpenHandoffSchema } from './schema.ts'

export const contract = {
  open: adminProcedure('dict:read')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/external/handoffs/open',
        summary: '核对并打开外部字典交接',
        tags: ['字典管理'],
      }),
    )
    .input(OpenHandoffSchema)
    .output(DictHandoffSchema),
}
