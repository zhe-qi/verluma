import { describeTable } from '@verluma/db-comments'

import { baseColumnComments, tenantColumnComments } from '../columns.ts'
import {
  enterpriseConnectors,
  enterpriseIdentities,
  enterpriseSyncRuns,
} from './enterprise-identity.ts'

const common = { id: baseColumnComments.id, ...tenantColumnComments }
export const enterpriseIdentityComments = [
  describeTable(enterpriseConnectors, {
    table: '企业应用连接器',
    columns: {
      ...common,
      platform: '平台',
      enterpriseId: '平台内企业 ID',
      appId: '企业应用 ID',
      credentials: '绑定连接器身份的密文与密钥版本',
      version: '同步单调栅栏版本',
      lastSuccessAt: '最近完整同步时间',
    },
  }),
  describeTable(enterpriseIdentities, {
    table: '应用内企业身份绑定',
    columns: {
      ...common,
      connectorId: '企业连接器 ID',
      subjectType: '外部标识类型',
      subjectId: '应用内稳定标识',
      userId: '绑定账号 ID',
      status: '身份核对状态',
      departmentIds: '由当前连接器创建的任职部门',
      verifiedAt: '上次核对时间',
    },
  }),
  describeTable(enterpriseSyncRuns, {
    table: '企业通讯录同步记录',
    columns: {
      ...common,
      connectorId: '企业连接器 ID',
      version: '本批栅栏版本',
      actorId: '发起人账号 ID',
      state: '同步结果',
      report: '差异、审批摘要与异常原因，不含原始响应及密钥',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
