import { expect, test } from 'vitest'
import { ZodError } from 'zod'

import {
  applyWorkbenchEdits,
  createWorkbenchPreset,
  projectWorkbench,
  workbenchBoard,
  workbenchEntries,
  WorkbenchDefinitionSchema,
  WorkbenchEditsSchema,
  WorkbenchViewSchema,
  WorkbenchHistoryInputSchema,
  type WorkbenchCard,
} from '@verluma/contract'

import { workbenchRequests } from './workbench-data'

const full = { audit: true, ops: true }
const personal = { audit: false, ops: false }
const metric: WorkbenchCard = {
  type: 'Metric',
  props: { scope: 'personal', width: 'quarter', key: 'operations', range: '7d' },
}

test('预设只加载当前授权的统计，重建后按实际数据源与周期去重', () => {
  for (const audit of [false, true]) {
    for (const ops of [false, true]) {
      const caps = { audit, ops }
      const preset = createWorkbenchPreset(caps)
      expect(workbenchRequests(preset, caps)).toEqual({
        charts: true,
        personal: new Set(['30d']),
        audit: new Set(audit ? ['30d'] : []),
        ops: new Set(ops ? ['30d'] : []),
      })
    }
  }
  const preset = createWorkbenchPreset(full)
  const rebuild = applyWorkbenchEdits(
    preset,
    [
      {
        op: 'rebuild',
        cards: Array.from({ length: 4 }, (_, n) => ({ id: 'kpi' + n, card: metric })),
      },
    ],
    full,
  )
  expect(workbenchRequests(rebuild, full)).toEqual({
    charts: true,
    personal: new Set(['7d']),
    audit: new Set(),
    ops: new Set(),
  })
  const fixed = applyWorkbenchEdits(
    rebuild,
    [
      {
        op: 'add',
        id: 'radar',
        card: { type: 'Radar', props: { scope: 'ops', range: '90d', width: 'half' } },
      },
      {
        op: 'add',
        id: 'activity',
        card: { type: 'Activities', props: { scope: 'audit', range: 'shared', width: 'half' } },
      },
    ],
    full,
  )
  expect(workbenchRequests(fixed, full)).toEqual({
    charts: true,
    personal: new Set(['7d', '30d']),
    audit: new Set(['90d', '30d']),
    ops: new Set(['90d']),
  })
  expect(workbenchRequests(fixed, personal)).toEqual(
    workbenchRequests(projectWorkbench(fixed, personal), personal),
  )
})

test('仅为可见的图表和指标卡预加载图表库', () => {
  const definition = applyWorkbenchEdits(
    createWorkbenchPreset(full),
    [
      {
        op: 'rebuild',
        cards: [
          {
            id: 'activity',
            card: {
              type: 'Activities',
              props: { scope: 'personal', range: 'shared', width: 'half' },
            },
          },
          {
            id: 'modules',
            card: { type: 'Modules', props: { scope: 'personal', range: 'shared', width: 'half' } },
          },
          {
            id: 'radar',
            card: { type: 'Radar', props: { scope: 'ops', range: 'shared', width: 'half' } },
          },
        ],
      },
    ],
    full,
  )
  expect(workbenchRequests(definition, full).charts).toBe(true)
  expect(workbenchRequests(definition, personal).charts).toBe(false)
  expect(workbenchRequests(projectWorkbench(definition, personal), personal).charts).toBe(false)
})

test('拒绝根循环、孤立、重复或缺失引用，以及非目录字段、动态绑定与越权组合', () => {
  const board = (children: string[]) => ({ type: 'Board', props: { range: '7d' }, children })
  const valid = { root: 'board', elements: { board: board(['metric']), metric } }
  expect(WorkbenchDefinitionSchema.parse(valid)).toEqual(valid)
  for (const keys of [['board'], ['metric', 'metric'], ['absent'], []]) {
    expect(
      WorkbenchDefinitionSchema.safeParse({
        root: 'board',
        elements: { board: board(keys), metric },
      }).success,
    ).toBe(false)
  }
  for (const invalid of [
    { ...metric, type: 'Unknown' },
    { ...metric, on: { press: { action: 'setState' } } },
    { ...metric, children: ['board'] },
    { ...metric, children: ['metric'] },
    { ...metric, props: { ...metric.props, range: { $state: '/range' } } },
    { ...metric, props: { ...metric.props, url: '/data' } },
    { ...metric, props: { ...metric.props, key: 'activeUsers' } },
    { ...metric, props: { ...metric.props, key: 'asyncHealthRate', scope: 'audit' } },
    { type: 'Hidden', props: {} },
  ]) {
    expect(
      WorkbenchDefinitionSchema.safeParse({
        root: 'board',
        elements: { board: board(['metric']), metric: invalid },
      }).success,
    ).toBe(false)
  }
  for (const id of ['constructor', 'hidden-1', 'board', 'abc.', 'A'.repeat(65)]) {
    expect(WorkbenchEditsSchema.safeParse([{ op: 'add', id, card: metric }]).success).toBe(false)
  }
})

test('上限内允许 24 张卡和 24 项修改，合并后重新校验数量与体积', () => {
  const preset = createWorkbenchPreset(personal)
  const cards = Array.from({ length: 24 }, (_, n) => ({
    id: ('k' + n).padEnd(64, 'x'),
    card: metric,
  }))
  const edit = { op: 'rebuild', cards } as const
  const max = applyWorkbenchEdits(preset, [edit], personal)
  expect(workbenchBoard(max).children).toHaveLength(24)
  expect(() =>
    applyWorkbenchEdits(max, [{ op: 'add', id: 'extra', card: metric }], personal),
  ).toThrow(ZodError)
  const tooLarge = [edit, edit, edit]
  expect(JSON.stringify(tooLarge).length).toBeGreaterThan(8192)
  expect(WorkbenchEditsSchema.safeParse(tooLarge).success).toBe(false)
  const ranges = Array.from({ length: 24 }, () => ({ op: 'range', range: '30d' }))
  expect(WorkbenchEditsSchema.safeParse(ranges).success).toBe(true)
  expect(WorkbenchEditsSchema.safeParse([...ranges, ranges[0]]).success).toBe(false)
  expect(WorkbenchViewSchema.shape.title.safeParse('文'.repeat(80)).success).toBe(true)
  expect(WorkbenchViewSchema.shape.title.safeParse('文'.repeat(81)).success).toBe(false)
  expect(WorkbenchHistoryInputSchema.parse({})).toEqual({ page: 1, pageSize: 20 })
  expect(WorkbenchHistoryInputSchema.safeParse({ pageSize: 50 }).success).toBe(true)
  expect(WorkbenchHistoryInputSchema.safeParse({ pageSize: 51 }).success).toBe(false)
})

test('局部修改不改变起点，重建后保留不可见卡片，客户端投影与服务端完整草稿保持一致', () => {
  const base = createWorkbenchPreset(full)
  const draft = applyWorkbenchEdits(
    base,
    [
      { op: 'remove', id: 'card6' },
      { op: 'resize', id: 'card5', width: 'full' },
    ],
    full,
  )
  const intact = ({ id }: { id: string }) => !['card5', 'card6'].includes(id)
  expect(workbenchEntries(draft).filter(intact)).toEqual(workbenchEntries(base).filter(intact))
  expect(workbenchEntries(base)).toHaveLength(9)
  const locked = projectWorkbench(draft, personal)
  expect(JSON.stringify(locked)).not.toContain('card5')
  const changes = [
    { op: 'rebuild', cards: [{ id: 'fresh', card: metric }] },
    { op: 'removeHidden', id: 'hidden-2' },
  ] as const
  const edits = WorkbenchEditsSchema.parse(changes)
  const saved = applyWorkbenchEdits(draft, edits, personal)
  const preview = applyWorkbenchEdits(locked, edits, personal)
  expect(workbenchEntries(projectWorkbench(saved, personal)).map(({ card }) => card)).toEqual(
    workbenchEntries(preview).map(({ card }) => card),
  )
  expect(workbenchEntries(saved).slice(0, -1)).toEqual(
    workbenchEntries(draft).filter(({ id }) => id !== 'card3'),
  )
  expect(() =>
    applyWorkbenchEdits(draft, [{ op: 'replace', id: 'card1', card: metric }], personal),
  ).toThrow('卡片不可用')
  expect(() =>
    applyWorkbenchEdits(
      draft,
      [{ op: 'rebuild', cards: [{ id: 'card1', card: metric }] }],
      personal,
    ),
  ).toThrow('卡片标识重复')
})
