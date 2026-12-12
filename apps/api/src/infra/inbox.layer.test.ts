import { expect, it } from 'vitest'

import { INBOX_CHANNEL_KEY, APPROVAL_INBOX_CHANNEL } from '#shared/approval-bindings'

import { inboxNotificationValues } from './inbox.layer.ts'

it('普通消息允许空元数据，审批消息由系统确定渠道并保留业务字段', () => {
  const now = Temporal.Instant.fromEpochMilliseconds(0)
  const input = {
    recipientId: 'recipient',
    category: 'system',
    title: '通知',
    content: '待处理',
  } as const
  expect(inboxNotificationValues(input, now)).toEqual({
    ...input,
    actionUrl: null,
    meta: null,
    createdAt: now,
  })
  expect(
    inboxNotificationValues(
      { ...input, channel: 'approval', meta: { id: 1, [INBOX_CHANNEL_KEY]: 'other' } },
      now,
    ).meta,
  ).toEqual({ id: 1, [INBOX_CHANNEL_KEY]: APPROVAL_INBOX_CHANNEL })
})
