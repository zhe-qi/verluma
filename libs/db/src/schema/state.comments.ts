import { describeTable } from '@verluma/db-comments'

import { stateEntries, stateEvents, stateLeases, stateSessions, stateUsage } from './state.ts'

export const stateComments = [
  describeTable(stateEntries, {
    table: '共享缓存、认证凭证、窗口计数及权限版本',
    columns: {
      key: '带用途和作用域的唯一键',
      value: '序列化状态或十进制计数',
      expiresAt: '读取截止时间，空值表示持久版本',
    },
  }),
  describeTable(stateSessions, {
    table: '跨进程登录会话及设备绑定',
    columns: {
      id: '会话编号',
      userId: '认证用户编号',
      token: '登录令牌',
      payload: '认证会话与用户快照',
      publicKey: '绑定设备公钥',
      refreshSlot: '最近使用的设备刷新时间片',
      expiresAt: '会话与绑定的共同截止时间',
    },
  }),
  describeTable(stateEvents, {
    table: '短期跨进程通知记录',
    columns: {
      id: '广播编号，也是数据库通知的唯一载荷',
      channel: '广播频道',
      message: '序列化事件',
      expiresAt: '补读截止时间',
    },
  }),
  describeTable(stateLeases, {
    table: '带所有者的排他租约',
    columns: {
      resource: '独占资源标识',
      owner: '本次获取的唯一持有凭证',
      expiresAt: '续租截止时间',
    },
  }),
  describeTable(stateUsage, {
    table: '并发窗口与用量预留结算明细',
    columns: {
      key: '请求或步骤幂等键',
      subject: '流通道或自然日配额主体',
      kind: '并发、限频、预留或结算',
      units: '占用数量或实际用量',
      expiresAt: '占用失效或结算留存截止时间',
    },
  }),
] as const
