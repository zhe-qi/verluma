import { defineAgentQuery } from '#shared/agent-query'
import { DictTypeSchema } from '@verluma/contract'

import { exactDictQuery } from './queries.ts'

// 外部入口还需签发页面交接链接，继续由本切片的 external.ts 处理。
const fields = DictTypeSchema.shape
export const agentQuery = defineAgentQuery({
  name: exactDictQuery.name,
  description: exactDictQuery.description,
  required: 'dict:read',
  shape: exactDictQuery.shape,
  output: { id: fields.id, code: fields.code, name: fields.name, status: fields.status },
  nullable: true,
  execute: exactDictQuery.execute,
})
