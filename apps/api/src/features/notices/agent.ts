import { defineAgentList, defineAgentQuery } from '#shared/agent-query'
import { ListNoticesInputSchema, NoticeIdInputSchema, NoticeSchema } from '@verluma/contract'

import { getNoticeById, listNotices } from './service.ts'

const fields = NoticeSchema.shape

export const agentQuery = defineAgentQuery({
  name: 'getNoticeStatus',
  description: '按公告 ID 核对草稿、发布或撤回状态与修订时间，不返回正文、受众或发布人。',
  required: 'notice:read',
  external: true,
  resource: 'notice',
  shape: NoticeIdInputSchema.shape,
  output: { id: fields.id, status: fields.status, updatedAt: fields.updatedAt },
  execute: ({ id }) => getNoticeById(id),
})

export const noticeList = defineAgentList({
  name: 'queryNotices',
  description: '按状态分页核对公告 ID、状态与更新时间。总数是符合条件的公告数，不是收件人数。',
  required: 'notice:read',
  external: true,
  externalScope: 'notice:list',
  resource: 'notice',
  shape: { status: ListNoticesInputSchema.shape.status },
  output: { id: fields.id, status: fields.status, updatedAt: fields.updatedAt },
  execute: (input) => listNotices(ListNoticesInputSchema.parse(input)),
})
