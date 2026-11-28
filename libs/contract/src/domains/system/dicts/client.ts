import { clientProcedure, contractRoute } from '#core/meta'

import { DictCodeInputSchema, DictWithItemsSchema } from './schema.ts'

export const clientDictsContract = {
  getByCode: clientProcedure('dict:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts/{code}',
        summary: '按字典编码获取启用中的字典项列表',
        tags: ['字典管理'],
      }),
    )
    .input(DictCodeInputSchema)
    .output(DictWithItemsSchema),
}
