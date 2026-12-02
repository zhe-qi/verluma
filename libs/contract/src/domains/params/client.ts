import { clientProcedure, contractRoute } from '#core/meta'

import { ParamKeyInputSchema, PublicParamSchema } from './schema.ts'

export const clientParamsContract = {
  getByKey: clientProcedure('param:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params/{key}',
        summary: '按参数键读取系统参数值',
        tags: ['系统参数'],
      }),
    )
    .input(ParamKeyInputSchema)
    .output(PublicParamSchema),
}
