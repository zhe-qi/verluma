import { describe, expect, it } from 'vitest'

import { applyWorkbenchEdits, createWorkbenchPreset, workbenchEntries } from '@verluma/contract'

import {
  classifyPageIntent,
  layoutClarification,
  layoutIntent,
  layoutQuestion,
  layoutTools,
  resumeLayout,
  stageLayout,
  type WorkbenchDraft,
} from './ai.logic.ts'

describe('页面操作与回答边界', () => {
  it.each([
    '全选研发中心停用账号',
    '帮我全选研发中心停用账号',
    '筛选并选中研发中心全部停用账号',
    '请把研发部已停用的用户全部勾选',
  ])('只勾选已有停用账号 %s', (text) => {
    expect(classifyPageIntent(text)).toMatchObject({ selection: 'select', answerOnly: false })
  })

  it.each([
    '已选中有几个停用账号',
    '我选了几个停用账号',
    '选中的账号已停用',
    '选中的有停用账号',
    '已选账号不需要停用',
    '我刚刚停用了所选账号',
    '停用选中的人需要什么权限',
    '停用选中的人要走审批流程',
    '我勾选的账号都是停用的吗？',
    '选中的用户能停用吗',
    '不要停用已选账号',
    '别全选研发中心停用账号',
    '为什么停用我勾选的账号',
    '核对选中的用户',
  ])('只读核对 %s', (text) => {
    expect(classifyPageIntent(text)).toMatchObject({ selection: 'observe', answerOnly: true })
  })

  it.each([
    '把选中的账号停用',
    '停用选中的人',
    '请停用我勾选的账号',
    '把跨页勾选的账号交给另一人复核，批准后停用',
  ])('只进入原页面复核 %s', (text) => {
    expect(classifyPageIntent(text)).toMatchObject({ selection: 'disable', answerOnly: false })
  })

  it('手工选择与原文完整 ID 不可混用', () => {
    const id = 'abcde123-1234-4567-8901-123456abcdef'
    expect(classifyPageIntent('停用所选账号，另加 ' + id).selection).toBe('mixed')
    expect(classifyPageIntent('批量停用 ' + id).selection).toBeNull()
    expect(classifyPageIntent('停用所选账号，另加 abcde123').selection).not.toBe('mixed')
  })

  it.each([
    '只在聊天里列出启用用户',
    '只在聊天里写公告，不要保存',
    '改成在聊天里给我',
    '不要动页面',
    '不动页面，只给我结果',
    '先别创建公告草稿',
    '你刚才打开的是哪个页面',
    '请不要帮我从页面中筛选',
    '在聊天里拟一份公告',
    '先别填表单',
    '先别动当前页面',
    '不要在页面上操作',
    '别帮我筛选',
    '怎么筛选',
    '你刚才为什么打开用户管理',
    '回顾一下刚才的操作',
    '先别预填公告',
    '只回答，帮我填到公告页',
  ])('仅回答 %s', (text) => {
    expect(classifyPageIntent(text)).toMatchObject({ answerOnly: true, prefill: false })
  })

  it('单独限制跳转、筛选、提交与取消，不阻止允许的操作', () => {
    expect(classifyPageIntent('不用跳转，直接在当前页筛选启用账号')).toMatchObject({
      stayHere: true,
      answerOnly: false,
      openOnly: false,
    })
    expect(classifyPageIntent('打开用户管理，别筛选')).toMatchObject({
      stayHere: false,
      openOnly: true,
      answerOnly: false,
    })
    expect(classifyPageIntent('替我填一下公告表单').prefill).toBe(true)
    expect(classifyPageIntent('在这里拟一段今晚停机通知，别入库').answerOnly).toBe(true)
    expect(classifyPageIntent('帮我筛选启用的用户，只发在聊天里').answerOnly).toBe(true)
    expect(classifyPageIntent('帮我填到公告页，别提交')).toMatchObject({
      prefill: true,
      answerOnly: false,
    })
    expect(classifyPageIntent('算了，只在这里回答')).toMatchObject({
      cancel: true,
      answerOnly: true,
    })
    expect(classifyPageIntent('取消删除')).toMatchObject({ cancel: true, answerOnly: true })
    expect(classifyPageIntent('取消筛选条件')).toMatchObject({ cancel: false, answerOnly: false })
    expect(classifyPageIntent('把刚才的结果放到页面').answerOnly).toBe(false)
    expect(classifyPageIntent('/tool createNoticeDraft {"title":"预填"}').prefill).toBe(false)
  })
})

describe('工作台布局澄清', () => {
  const caps = { audit: false, ops: false }
  const definition = applyWorkbenchEdits(
    createWorkbenchPreset(caps),
    [
      {
        op: 'add',
        id: 'another',
        card: { type: 'Trend', props: { scope: 'personal', range: '7d', width: 'half' } },
      },
    ],
    caps,
  )
  const draft: WorkbenchDraft = {
    base: {
      definition,
      revision: 3,
      readOnly: false,
      title: '测试',
      versionId: null,
      sourceVersionId: null,
      createdAt: null,
      presetRevision: 'v1',
    },
    definition,
    edits: [],
    complete: false,
  }

  it.each([
    '打开工作台查看最近新增用户',
    '看一下首页新增用户趋势图',
    '先别删除工作台趋势图',
    '工作台查看最近删除的用户',
    '工作台最近删除了多少用户',
    '工作台最近删除的用户',
    '把刚才的结果从工作台放到用户管理，先确认范围',
    '先不改布局，只查看工作台',
    '为什么删除工作台趋势图',
  ])('不开放持久化偏好 %s', (text) => {
    expect(layoutIntent(text)).toBe('read')
    expect(layoutTools(text, new Set(['ai:use'])).map((tool) => tool.riskTier)).toEqual(['read'])
    expect(layoutClarification(text, definition)).toBeUndefined()
  })

  it.each([
    ['删除趋势图', 'remove', { op: 'remove', id: 'another' }],
    ['把趋势图拉宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['工作台上那张趋势图调宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['请把工作台的趋势图放宽', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['帮我把趋势图调宽一点', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['把趋势图变窄', 'narrow', { op: 'resize', id: 'another', width: 'third' }],
    ['把趋势图移到第一位', 'moveFirst', { op: 'move', id: 'another', index: 0 }],
  ] as const)('第二张按原候选顺序只调整一张 %s', (text, operation, edit) => {
    const goal = layoutClarification(text, definition)!
    expect(goal).toEqual({ type: 'layout', ids: ['card5', 'another'], operation })
    expect(layoutQuestion(text, definition)).toContain('第2张')
    const result = resumeLayout({ ...goal, revision: 3 }, 2, draft, caps)
    expect(result.edits).toEqual([edit])
    expect(result.complete).toBe(true)
    expect(result.definition).toEqual(applyWorkbenchEdits(definition, [edit], caps))
    expect(workbenchEntries(result.definition).find(({ id }) => id === 'card5')?.card).toEqual(
      definition.elements.card5,
    )
  })

  it('W02 删除第二张趋势图时拒绝模型删除第一张', () => {
    const intent = '删除第二张趋势图'
    expect(layoutQuestion(intent, definition)).toBeUndefined()
    expect(() =>
      stageLayout(draft, { edits: [{ op: 'remove', id: 'card5' }] }, intent, caps),
    ).toThrow('当前请求不能这样修改工作台')
    const edits = [{ op: 'remove', id: 'another' }] as const
    const result = stageLayout(draft, { edits }, intent, caps)
    expect(result.edits).toEqual(edits)
    expect(result.complete).toBe(true)
    expect(result.definition.elements.card5).toEqual(definition.elements.card5)
    expect(result.definition.elements.another).toBeUndefined()
  })

  it.each([
    ['把第一张趋势图放宽', { op: 'resize', id: 'card5', width: 'full' }],
    ['请把工作台的第 2 张趋势图卡片调宽一点', { op: 'resize', id: 'another', width: 'wide' }],
    ['把最后一张趋势图缩窄', { op: 'resize', id: 'another', width: 'third' }],
    ['把第二个趋势图移到第一位', { op: 'move', id: 'another', index: 0 }],
  ] as const)('直接指明序号时按原卡片参数执行 %s', (text, edit) => {
    expect(layoutQuestion(text, definition)).toBeUndefined()
    const result = stageLayout(draft, { edits: [edit] }, text, caps)
    expect(result.definition).toEqual(applyWorkbenchEdits(definition, [edit], caps))
  })

  it.each([
    ['删除第二张趋势图', [{ op: 'move', id: 'another', index: 0 }]],
    [
      '删除第二张趋势图',
      [
        { op: 'remove', id: 'another' },
        { op: 'range', range: '7d' },
      ],
    ],
    ['把第二张趋势图加宽', [{ op: 'resize', id: 'another', width: 'full' }]],
    ['把第二张趋势图置顶', [{ op: 'move', id: 'another', index: 1 }]],
    ['删除第三张趋势图', [{ op: 'remove', id: 'another' }]],
    ['删除第一张和第二张趋势图', [{ op: 'remove', id: 'another' }]],
    ['调整第二张趋势图', [{ op: 'remove', id: 'another' }]],
  ] as const)('拒绝序号越界、动作不明或模型提交不符的编辑 %s', (text, edits) => {
    expect(() => stageLayout(draft, { edits }, text, caps)).toThrow('当前请求不能这样修改工作台')
  })

  it('不能跨工具调用夹带其他动作或按重排后的草稿选择第二张', () => {
    const intent = '删除第二张趋势图'
    const edits = [{ op: 'remove', id: 'another' }]
    expect(() => stageLayout(draft, { edits, more: true }, intent, caps)).toThrow(
      '当前请求不能这样修改工作台',
    )
    const reordered = stageLayout(
      draft,
      { edits: [{ op: 'move', id: 'another', index: 0 }], more: true },
      '调整工作台排版',
      caps,
    )
    for (const id of ['card5', 'another']) {
      expect(() => stageLayout(reordered, { edits: [{ op: 'remove', id }] }, intent, caps)).toThrow(
        '当前请求不能这样修改工作台',
      )
    }
  })

  it.each([
    '调整趋势图',
    '删除所有趋势图',
    '删除第二张趋势图',
    '移除趋势图并加宽',
    '把趋势图改为近七天',
    '我说过删除趋势图',
  ])('没有唯一明确操作不生成可恢复目标 %s', (text) => {
    expect(layoutClarification(text, definition)).toBeUndefined()
  })

  it('恢复时沿用当前权限与宽度上限，不能退回另一张同名卡片', () => {
    const goal = { ...layoutClarification('加宽趋势图', definition)!, revision: 3 }
    const changed = applyWorkbenchEdits(
      definition,
      [
        {
          op: 'replace',
          id: 'another',
          card: { type: 'Trend', props: { scope: 'audit', range: '7d', width: 'half' } },
        },
      ],
      { ...caps, audit: true },
    )
    expect(() =>
      resumeLayout(
        goal,
        2,
        { ...draft, definition: changed, base: { ...draft.base, definition: changed } },
        caps,
      ),
    ).toThrow('卡片不可用')
    const full = applyWorkbenchEdits(
      definition,
      [{ op: 'resize', id: 'another', width: 'full' }],
      caps,
    )
    expect(() =>
      resumeLayout(
        goal,
        2,
        { ...draft, definition: full, base: { ...draft.base, definition: full } },
        caps,
      ),
    ).toThrow('卡片宽度已达边界')
  })

  it('过期、候选变动、越界、只读及已有其他编辑均不能继续', () => {
    const goal = { ...layoutClarification('删除趋势图', definition)!, revision: 3 }
    for (const ordinal of [0, 1.5, 3]) {
      expect(() => resumeLayout(goal, ordinal, draft, caps)).toThrow('工作台版本或候选卡片已变化')
    }
    for (const ids of [['card5'], ['another', 'card5'], ['card5', 'card5'], ['card5', 'card6']]) {
      expect(() => resumeLayout({ ...goal, ids }, 2, draft, caps)).toThrow(
        '工作台版本或候选卡片已变化',
      )
    }
    expect(() => resumeLayout({ ...goal, revision: 2 }, 2, draft, caps)).toThrow(
      '工作台版本或候选卡片已变化',
    )
    expect(() =>
      resumeLayout(goal, 2, { ...draft, base: { ...draft.base, readOnly: true } }, caps),
    ).toThrow('当前请求不能这样修改工作台')
    expect(() =>
      resumeLayout(goal, 2, { ...draft, edits: [{ op: 'remove', id: 'card6' }] }, caps),
    ).toThrow('工作台版本或候选卡片已变化')
  })
})
