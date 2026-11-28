import { contractRoute, publicProcedure } from '#core/meta'

import { DictCodeInputSchema, DictWithItemsSchema } from './schema.ts'

export const publicDictsContract = {
  getByCode: publicProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts/{code}',
        summary: '获取公开字典的启用字典项列表',
        tags: ['公开字典'],
      }),
    )
    .input(DictCodeInputSchema)
    .output(DictWithItemsSchema),
}
