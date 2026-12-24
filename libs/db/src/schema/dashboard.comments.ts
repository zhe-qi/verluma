import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import { workbenchVersions, workbenchSelections } from './dashboard.ts'

export const dashboardComments = [
  describeTable(workbenchVersions, {
    table: '个人工作台永久版本及保存回执',
    columns: {
      id: baseColumnComments.id,
      userId: '所属用户',
      requestId: '幂等请求标识',
      requestHash: '规范化编辑请求摘要',
      sourceVersionId: '来源个人版本，空表示系统预设',
      presetRevision: '来源系统预设修订，含当时的可用组件范围',
      conversationId: '来源助手会话，独立于会话清理',
      title: '服务端生成的工作台标题',
      definition: '受限的工作台布局定义，不含业务数据',
      selected: '提交时是否自动选用',
      revision: '提交时的选择修订号',
      createdAt: baseColumnComments.createdAt,
    },
  }),
  describeTable(workbenchSelections, {
    table: '用户上次选用的工作台',
    columns: {
      userId: '所属用户',
      versionId: '当前版本，空表示系统预设',
      revision: '选择修订号',
      updatedAt: baseColumnComments.updatedAt,
    },
  }),
] as const
