import { describe, expect, it } from 'vitest'

import {
  AiAuditToolExecutionSchema,
  AiChatRequestSchema,
  AiExecutionSnapshotSchema,
  AiScopeSnapshotSchema,
  AiToolExecutionOutputSchema,
  AiWriteProposalSchema,
} from './domains.gen.ts'

describe('AI 助手 v2 契约', () => {
  const id = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b50'

  it('提问允许站内路径，剥离已删除的旧页面字段并拒绝非法路径与附加路由标题', () => {
    const base = {
      trigger: 'submit-message',
      message: { id, text: '查看当前页面' },
      browserPageRead: true,
    }
    expect(AiChatRequestSchema.parse(base)).toEqual(base)
    expect(
      AiChatRequestSchema.parse({
        ...base,
        pageContext: { pathname: '/system/users', title: '用户管理' },
      }),
    ).toEqual(base)
    for (const pathname of ['/', '/system/users', '/custom/orders']) {
      const input = { ...base, routeContext: { pathname } }
      expect(AiChatRequestSchema.parse(input)).toEqual(input)
    }
    for (const pathname of [
      '//example.com',
      '../etc',
      '/system/../etc',
      'system/users',
      '/system/users?a=1',
      '/System/users',
      '/system/user list',
    ]) {
      expect(AiChatRequestSchema.safeParse({ ...base, routeContext: { pathname } }).success).toBe(
        false,
      )
    }
    expect(
      AiChatRequestSchema.safeParse({
        ...base,
        routeContext: { pathname: '/system/users', title: '用户管理' },
      }).success,
    ).toBe(false)
  })

  it('快照保留空部门集合，并校验版本、权限集合和脱敏指纹', () => {
    const scope = { kind: 'DEPT_SET', departmentIds: [] }
    expect(AiScopeSnapshotSchema.parse(scope)).toEqual(scope)
    expect(AiScopeSnapshotSchema.safeParse({ kind: 'DEPT' }).success).toBe(false)

    const snapshot = {
      projectionVersion: 'v3',
      requiredReadPermissions: ['user:read'],
      redactFieldsHash: 'a'.repeat(64),
      egressPolicyId: '默认策略',
      cardArgs: {},
      cardResult: [],
      modelArgs: {},
      modelOutput: null,
    }
    expect(AiExecutionSnapshotSchema.parse(snapshot)).toEqual(snapshot)
    for (const invalid of [
      { projectionVersion: 'v2' },
      { requiredReadPermissions: [] },
      { requiredReadPermissions: ['unknown:read'] },
      { redactFieldsHash: 'A'.repeat(64) },
    ]) {
      expect(AiExecutionSnapshotSchema.safeParse({ ...snapshot, ...invalid }).success).toBe(false)
    }
  })

  it('校验审批提案的两种分支，并拒绝透传已删除的旧审批提示字段', () => {
    const proposal = {
      version: 1,
      kind: 'update',
      actionLabel: '停用用户',
      target: { resourceType: 'user', resourceId: id, displayName: '示例用户' },
      changes: [{ field: 'status', label: '状态', before: '启用', after: '停用' }],
    }
    expect(AiWriteProposalSchema.safeParse(proposal).success).toBe(false)
    const update = {
      ...proposal,
      precondition: {
        expectedUpdatedAt: '2026-12-05T00:00:00Z',
        expectedValues: { status: 'active' },
      },
    }
    expect(AiWriteProposalSchema.parse(update)).toEqual(update)
    const create = {
      version: 1,
      kind: 'create',
      actionLabel: '起草公告',
      target: { resourceType: 'notice', parentResourceId: null, displayName: '示例草稿' },
      previewFields: [{ field: 'title', label: '标题', value: '示例草稿' }],
    }
    expect(AiWriteProposalSchema.parse(create)).toEqual(create)
    for (const proposal of [update, create]) {
      const custom = { ...proposal, target: { ...proposal.target, resourceType: 'custom_order' } }
      expect(AiWriteProposalSchema.parse(custom)).toEqual(custom)
      for (const resourceType of ['', 'Invalid-Type', '123']) {
        const invalid = { ...proposal, target: { ...proposal.target, resourceType } }
        expect(AiWriteProposalSchema.safeParse(invalid).success).toBe(false)
      }
    }

    const card = {
      visibility: 'current',
      notice: '当前可见结果',
      executionId: id,
      approvalStatus: 'pending',
      executionStatus: 'pending',
      expiresAt: null,
      toolName: 'setUserStatus',
      args: {},
      result: null,
    }
    const output = { kind: 'card', card: { ...card, proposal: update } }
    expect(AiToolExecutionOutputSchema.parse(output)).toEqual(output)
    expect(
      AiToolExecutionOutputSchema.parse({
        kind: 'card',
        card: { ...card, legacyPendingNotice: '该审批单来自旧版本，请重新发起' },
      }),
    ).toEqual({ kind: 'card', card })
    const auditProposal = AiAuditToolExecutionSchema.pick({ proposal: true })
    expect(auditProposal.parse({})).toEqual({})
    expect(auditProposal.parse({ proposal: null })).toEqual({ proposal: null })
    expect(auditProposal.parse({ proposal: update })).toEqual({ proposal: update })
  })

  it('可恢复错误只接受白名单候选字段和至多五项候选', () => {
    const candidate = { id, label: '示例部门' }
    const error = { code: 'AMBIGUOUS_MATCH', message: '匹配到多个部门', retryable: true }
    const output = { kind: 'recoverable_error', error: { ...error, candidates: [candidate] } }
    expect(AiToolExecutionOutputSchema.parse(output)).toEqual(output)
    for (const candidates of [
      Array.from({ length: 6 }, () => candidate),
      [{ ...candidate, extra: '隐藏字段' }],
    ]) {
      expect(
        AiToolExecutionOutputSchema.safeParse({ ...output, error: { ...error, candidates } })
          .success,
      ).toBe(false)
    }
  })
})
