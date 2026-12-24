import { Effect } from 'effect'
import { z } from 'zod'

import { exactDictQuery } from '#features/dicts/queries'
import { listDictItems } from '#features/dicts/service'
import { defineAgentQuery } from '#shared/agent-query'
import {
  DictCodeInputSchema,
  ListDictItemsInputSchema,
  RecordStatusSchema,
} from '@verluma/contract'

export const agentQuery = defineAgentQuery({
  name: 'checkDictHealth',
  description:
    '需要核对可用项数量时按完整编码查询，同时返回状态。缺失时状态为空，停用类型无可用项。仅核对编码占用时用 findDictTypeByCode。',
  required: 'dict:read',
  external: true,
  externalAdapter: 'external-dicts',
  resource: 'dict_type',
  shape: DictCodeInputSchema.shape,
  output: { status: RecordStatusSchema.nullable(), available: z.int().nonnegative() },
  execute: Effect.fnUntraced(function* (input) {
    const type = yield* exactDictQuery.execute(input)
    if (type?.status !== 'active') {
      return { status: type?.status ?? null, available: 0 }
    }
    const page = yield* listDictItems(
      ListDictItemsInputSchema.parse({
        dictTypeId: type.id,
        status: 'active',
        pageSize: 1,
      }),
    )
    return { status: type.status, available: page.pagination.total }
  }),
})
