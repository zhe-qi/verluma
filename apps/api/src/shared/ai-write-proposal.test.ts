import { describe, expect, it } from 'vitest'

import {
  createPreview,
  publicProposal,
  updatePreview,
  type ProposalFormatSpec,
} from '#shared/ai-write-proposal'

const id = '00000000-0000-4000-8000-000000000001'
const expectedUpdatedAt = '2026-12-06T00:00:00Z'
const noticeSpec: ProposalFormatSpec = {
  fieldLabels: { title: '标题', content: '内容摘要', isPinned: '置顶' },
  displayNameFields: ['title'],
  fieldMaxLengths: { content: 160 },
}
const dictItemSpec: ProposalFormatSpec = {
  fieldLabels: { label: '标签', value: '值', extra: '扩展属性', sortOrder: '排序' },
  displayNameFields: ['label', 'value'],
  updateNameFields: ['label'],
  parentResourceFields: ['dictTypeId'],
  nestedJsonFields: ['extra'],
}
const userSpec: ProposalFormatSpec = {
  fieldLabels: { status: '账号状态' },
  updateNameFields: ['name', 'username', 'code'],
}

describe('写提案预览', () => {
  it('创建卡按字段白名单展示，正文摘要最多 160 个字符', () => {
    const proposal = createPreview(
      '创建公告',
      'notice',
      null,
      {
        title: '内部标题',
        content: '文'.repeat(170),
        isPinned: false,
        internal: '内部备注',
      },
      new Set(['title']),
      noticeSpec,
    )
    expect(proposal).toEqual({
      version: 1,
      kind: 'create',
      actionLabel: '创建公告',
      target: { resourceType: 'notice', parentResourceId: null, displayName: '创建公告' },
      previewFields: [
        { field: 'content', label: '内容摘要', value: '文'.repeat(160) },
        { field: 'isPinned', label: '置顶', value: 'false' },
      ],
    })
  })

  it('创建卡回放只从冻结的卡片参数重建，当前策略可以隐藏父级和显示名', () => {
    const proposalJson = createPreview(
      '添加字典项',
      'dict_item',
      id,
      { label: '旧标签' },
      new Set(),
      dictItemSpec,
    )
    const row = { proposalJson, snapshotJson: { cardArgs: { value: 'A' } } }
    expect(publicProposal(row, new Set(), false, dictItemSpec)).toMatchObject({
      target: { parentResourceId: id, displayName: 'A' },
      previewFields: [{ field: 'value', label: '值', value: 'A' }],
    })
    expect(publicProposal(row, new Set(['dictTypeId', 'displayName']), true, dictItemSpec)).toEqual(
      {
        ...proposalJson,
        target: { resourceType: 'dict_item', parentResourceId: null, displayName: '添加字典项' },
        previewFields: [{ field: 'value', label: '值', value: 'A' }],
      },
    )
    expect(
      publicProposal({ ...row, proposalJson: null }, new Set(), false, dictItemSpec),
    ).toBeNull()
  })

  it('旧版或未注册工具只回放原审批卡允许展示的字段和标签', () => {
    const proposalJson = createPreview(
      '添加字典项',
      'dict_item',
      id,
      { label: '', value: '旧值' },
      new Set(),
      dictItemSpec,
    )
    expect(proposalJson.target.displayName).toBe('旧值')
    const row = {
      proposalJson,
      snapshotJson: { cardArgs: { label: '隐藏标签', value: '冻结值', extra: { note: '隐藏' } } },
    }
    expect(publicProposal(row, new Set(['label', 'parentResourceId']), true)).toEqual({
      ...proposalJson,
      target: { resourceType: 'dict_item', parentResourceId: null, displayName: '添加字典项' },
      previewFields: [{ field: 'value', label: '值', value: '冻结值' }],
    })
  })

  it('更新保留事务所需原值，同时对外裁剪目标、前置条件和差异', () => {
    const fields = new Set(['username', 'private'])
    const expectedValues = { status: 'active', private: '内部前值' }
    const proposalJson = updatePreview(
      '设置账号状态',
      {
        resourceType: 'user',
        resourceId: id,
        names: { code: 'U-1', username: '不可展示', name: '示例', internal: '内部名称' },
        expectedUpdatedAt,
        expectedValues,
      },
      { status: 'disabled', private: '内部后值', newField: true },
      fields,
      userSpec,
    )
    expect(proposalJson.precondition).toEqual({ expectedUpdatedAt, expectedValues })
    const row = { proposalJson, snapshotJson: null }
    expect(publicProposal(row, fields, false, userSpec)).toEqual({
      ...proposalJson,
      target: { resourceType: 'user', resourceId: id, displayName: '示例 / U-1' },
      changes: [{ field: 'status', label: '账号状态', before: 'active', after: 'disabled' }],
      precondition: { expectedUpdatedAt, expectedValues: { status: 'active' } },
    })
    expect(publicProposal(row, new Set(['resourceId']), true, userSpec)).toBeNull()
  })

  it('策略变更后重新裁剪已格式化的嵌套差异，无法解码的旧值隐藏', () => {
    const proposalJson = updatePreview(
      '更新字典项',
      {
        resourceType: 'dict_item',
        resourceId: id,
        names: { label: '内部标签' },
        expectedUpdatedAt,
        expectedValues: { extra: '旧版非 JSON', sortOrder: 1 },
      },
      { extra: [{ note: '隐藏', keep: true }], sortOrder: 2 },
      new Set(),
      dictItemSpec,
    )
    expect(
      publicProposal(
        { proposalJson, snapshotJson: null },
        new Set(['note', 'sortOrder']),
        true,
        dictItemSpec,
      ),
    ).toEqual({
      ...proposalJson,
      target: { ...proposalJson.target, displayName: '更新字典项' },
      precondition: { expectedUpdatedAt, expectedValues: {} },
      changes: [{ field: 'extra', label: '扩展属性', before: null, after: '[{"keep":true}]' }],
    })
  })
})
