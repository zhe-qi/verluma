import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { outboxEvents } from './outbox.ts'

export const outboxComments = [
  describeTable(outboxEvents, {
    table: '随业务事务提交的 Hatchet 投递意图',
    columns: {
      id: baseColumnComments.id,
      taskName: '已注册的目标工作流名',
      subjectId: '关联业务对象的主键',
      dedupeKey: '同一工作流待投递期间使用的去重键；NULL 表示逐条投递',
      input: '投递给工作流的输入参数',
      traceId: '原请求的追踪标识',
      createdAt: baseColumnComments.createdAt,
      attempts: '领取次数，同时用作本次投递的回写版本',
      nextAttemptAt: '下次可领取时间，领取期间为租约到期时间',
      deliveredAt: '引擎确认接单时间，空值表示待投递',
      lastError: '最近一次投递失败的安全摘要',
    },
  }),
] as const
