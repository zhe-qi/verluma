import { describe, expect, it } from 'vitest'

import { applyWorkbenchEdits, createWorkbenchPreset, workbenchEntries } from '@verluma/contract'

import { layoutClarification, resumeLayout, stageLayout, type WorkbenchDraft } from './ai.logic.ts'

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
    ['删除趋势图', 'remove', { op: 'remove', id: 'another' }],
    ['把趋势图拉宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['工作台上那张趋势图调宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['请把工作台的趋势图放宽', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['帮我把趋势图调宽一点', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['把趋势图变窄', 'narrow', { op: 'resize', id: 'another', width: 'third' }],
    ['把趋势图移到第一位', 'moveFirst', { op: 'move', id: 'another', index: 0 }],
  ] as const)('第二张按原候选顺序只调整一张 %s', (_text, operation, edit) => {
    const { goal, question } = layoutClarification({ ask: { id: 'card5', operation } }, definition)!
    expect(goal).toEqual({ type: 'layout', ids: ['card5', 'another'], operation })
    expect(question).toContain('第2张')
    const result = resumeLayout({ ...goal, revision: 3 }, 2, draft, caps)
    expect(result.edits).toEqual([edit])
    expect(result.complete).toBe(true)
    expect(result.definition).toEqual(applyWorkbenchEdits(definition, [edit], caps))
    expect(workbenchEntries(result.definition).find(({ id }) => id === 'card5')?.card).toEqual(
      definition.elements.card5,
    )
  })

  it('模型只能提交合法的布局操作，不能混入隐藏卡片或隐式重建', () => {
    expect(
      stageLayout(draft, { edits: [{ op: 'remove', id: 'another' }] }, caps).definition.elements
        .card5,
    ).toEqual(definition.elements.card5)
    for (const input of [
      { edits: [{ op: 'removeHidden' }] },
      { edits: [{ op: 'rebuild', cards: [] }] },
      { edits: [{ op: 'remove', id: 'another' }], ordinal: 1 },
    ]) {
      expect(() => stageLayout(draft, input, caps)).toThrow(Error)
    }
    expect(
      layoutClarification({ ask: { id: 'missing', operation: 'remove' } }, definition),
    ).toBeUndefined()
  })

  it('恢复时沿用当前权限与宽度上限，不能退回另一张同名卡片', () => {
    const goal = {
      ...layoutClarification({ ask: { id: 'card5', operation: 'widen' } }, definition)!.goal,
      revision: 3,
    }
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
    const goal = {
      ...layoutClarification({ ask: { id: 'card5', operation: 'remove' } }, definition)!.goal,
      revision: 3,
    }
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
