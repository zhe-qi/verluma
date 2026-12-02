import { contractRoute, publicProcedure } from '#core/meta'

import {
  PublicParamsInputSchema,
  PublicParamsOutputSchema,
  PublicStartupParamsSchema,
} from './schema.ts'

export const publicParamsContract = {
  startup: publicProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params/startup',
        summary: '获取应用首屏所需的公开参数',
        tags: ['公开参数'],
      }),
    )
    .output(PublicStartupParamsSchema),
  list: publicProcedure
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params',
        summary: '获取前台公开可读的引导配置参数列表',
        tags: ['公开参数'],
      }),
    )
    .input(PublicParamsInputSchema.optional())
    .output(PublicParamsOutputSchema),
}
