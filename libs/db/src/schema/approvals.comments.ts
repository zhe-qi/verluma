import { describeTable } from '@verluma/db-comments'

import { baseColumnComments } from '../columns.ts'
import {
  approvalActiveDefinitions,
  approvalDefinitions,
  approvalVersions,
  approvalInstances,
  approvalNodes,
  approvalAssignments,
  approvalVotes,
  approvalEvents,
} from './approvals.ts'

export const approvalsComments = [
  describeTable(approvalDefinitions, {
    table: '审批流程草稿与最新发布版本',
    columns: {
      ...baseColumnComments,
      key: '流程唯一键',
      name: '流程名称',
      businessType: '业务适配器标识',
      graph: '可编辑流程图',
      revision: '草稿乐观锁版本',
      publishedVersion: '最近发布的版本号',
    },
  }),
  describeTable(approvalActiveDefinitions, {
    table: '审批业务当前生效的流程绑定',
    columns: {
      businessType: '业务适配器标识',
      definitionId: '生效流程定义，使用该定义最新发布的版本',
    },
  }),
  describeTable(approvalVersions, {
    table: '不可变的审批流程发布快照',
    columns: {
      id: '快照主键',
      definitionId: '流程定义',
      version: '定义内版本号',
      graph: '发布时流程图',
      createdAt: '发布时间',
    },
  }),
  describeTable(approvalInstances, {
    table: '审批申请与独立业务执行状态',
    columns: {
      ...baseColumnComments,
      definitionId: '流程定义',
      versionId: '发布快照',
      version: '绑定的版本号',
      definitionName: '发起时的流程名称',
      businessType: '业务适配器标识',
      businessId: '业务记录标识',
      businessVersion: '发起时业务版本',
      summary: '业务审批摘要',
      fields: '准许用于分支的数字字段快照',
      applicantId: '发起账号',
      status: '审批状态',
      executionStatus: '业务执行状态',
      executionError: '最近的业务失败诊断',
      currentNodeId: '当前等待或待推进的审批节点',
      resubmissionOf: '被撤回的原始申请',
    },
  }),
  describeTable(approvalNodes, {
    table: '审批实例的会签节点',
    columns: {
      id: '节点实例主键',
      instanceId: '所属审批实例',
      stepId: '流程图节点标识',
      title: '节点标题快照',
      quorum: '要求同意票数',
      status: '表决状态',
      deadlineAt: '投票截止时刻',
      createdAt: '指派时间',
      lastRemindedAt: '最近一次人工催办',
    },
  }),
  describeTable(approvalAssignments, {
    table: '审批节点的初始指派人员',
    columns: { nodeId: '审批节点', userId: '指派账号' },
  }),
  describeTable(approvalVotes, {
    table: '审批节点的不可重复表决',
    columns: {
      nodeId: '审批节点',
      userId: '投票账号',
      decision: '表决意见',
      reason: '驳回理由或同意说明',
      createdAt: '投票时间',
    },
  }),
  describeTable(approvalEvents, {
    table: '审批时间线事件',
    columns: {
      id: '事件主键',
      instanceId: '审批实例',
      nodeId: '关联审批节点',
      actorId: '操作账号，系统动作留空',
      kind: '事件类型',
      createdAt: '发生时间',
    },
  }),
] as const
