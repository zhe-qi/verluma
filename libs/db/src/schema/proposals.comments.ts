import { describeTable } from '@verluma/db-comments'

import { proposals } from './proposals.ts'

export const proposalsComments = [
  describeTable(proposals, {
    table: '独立于聊天留存的受控操作提案与执行账本',
    columns: {
      id: '稳定业务操作编号',
      actorId: '发起人',
      departmentId: '发起时主部门快照',
      authorityHash: '发起时任职与授权范围摘要',
      source: '发起入口',
      client: '客户端标识',
      callId: '首次调用关联编号',
      delegation: '外部委托复核信息，不含令牌',
      retryKey: '主体、入口、客户端、能力与稳定请求键的可逆元组',
      change: '规范化请求',
      diff: '冻结的完整差异及目标前置条件',
      digest: '绑定来源、差异及期限的摘要',
      revision: '能力和风险规则版本',
      version: '状态版本',
      state: '等待、决定或失效状态',
      reviewerId: '指定的独立审批人',
      submittedAt: '本人提交审批时间',
      decidedBy: '最终决定人',
      decidedAt: '决定时间',
      result: '原子写入的业务回执',
      auditIds: '同事务业务审计编号',
      createdAt: '受理时间',
      expiresAt: '决定截止时间',
    },
  }),
] as const
