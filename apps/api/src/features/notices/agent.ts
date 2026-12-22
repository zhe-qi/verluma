import { defineAgentQuery } from '#shared/agent-query'
import { NoticeIdInputSchema, NoticeSchema } from '@verluma/contract'

import { getNoticeById } from './service.ts'

const fields = NoticeSchema.shape

export const agentQuery = defineAgentQuery({
  name: 'getNoticeStatus',
  description: '按公告 ID 核对草稿、发布或撤回状态与修订时间，不返回正文、受众或发布人。',
  required: 'notice:read',
  shape: NoticeIdInputSchema.shape,
  output: { id: fields.id, status: fields.status, updatedAt: fields.updatedAt },
  execute: ({ id }) => getNoticeById(id),
})
