import { z } from 'zod'

import {
  workbenchCatalog,
  WorkbenchEditSchema,
  WorkbenchEditsSchema,
  workbenchProps,
  applyWorkbenchEdits,
  workbenchBoard,
  workbenchEntries,
  type WorkbenchCapabilities,
  type WorkbenchEdit,
  type WorkbenchEdits,
  type WorkbenchView,
} from '@verluma/contract'

const layoutInstructions = [
  '仅明确要求修改本人工作台偏好时，先 readWorkbench 获取当前布局，目标清晰时必须调用 editWorkbench。仅服务端回执能确认结果。',
  '用户说“把它加到首页”时，从最近可见的用户问题与查询结果确定指标、范围和周期，新建固定周期的卡片。已有跟随共享周期的同名卡也要保留。不要保存统计数值。',
  '只调整某张卡片的周期时用 replace 保留该卡的其他属性。若无法唯一定位或能力不支持，则停止编辑并询问。',
].join('\n')

export const listComponents = 'listWorkbenchComponents'
export const readLayout = 'readWorkbench'
export const editLayout = 'editWorkbench'

const ReadLayoutSchema = z.strictObject({
  ids: z.array(z.string().max(64)).max(24).optional(),
})
export const askLayout = z.strictObject({
  ask: z.strictObject({
    id: z.string().max(64),
    operation: z.enum(['remove', 'widen', 'narrow', 'moveFirst', 'full']),
  }),
})
export const chooseLayout = z.strictObject({ ordinal: z.int().min(1).max(24) })
const editSchema = z.strictObject({
  edits: WorkbenchEditsSchema,
  more: z.boolean().optional(),
  rebuild: z.boolean().optional(),
})

export function layoutTools(allowed: ReadonlySet<string>) {
  if (!allowed.has('ai:use')) {
    return []
  }
  const catalogTool = {
    name: listComponents,
    riskTier: 'read' as const,
    description:
      '询问有哪些组件、工作台当前展示什么或推荐看什么时先调用。返回本人可用的概览看板组件目录、用途和当前布局。目录不会另行展示，请直接列出组件，区分可添加与已展示，按业务目标推荐并说明原因，不虚构目录外能力。查数值用 queryDashboardStats。',
    schema: z.toJSONSchema(z.strictObject({})),
  }
  const read = {
    name: readLayout,
    riskTier: 'read' as const,
    description:
      '读取本人可用组件目录及当前工作台，按可见顺序返回卡片标识及参数。编辑前必须先调用。可按 ids 读取指定卡片。查询业务数据用 queryDashboardStats。',
    schema: z.toJSONSchema(ReadLayoutSchema),
  }
  // 对外只描述授权目录的紧凑参数，最终操作仍由同一严格契约逐项校验。
  const metric = workbenchProps.Metric.shape
  const ops = allowed.has('ops:read')
  const audit = allowed.has('audit:read')
  const catalog = workbenchCatalog({ ops, audit })
  const scopes = [...new Set(catalog.map(({ card }) => card.props.scope))]
  const keys = [
    ...new Set(catalog.flatMap(({ card }) => (card.type === 'Metric' ? [card.props.key] : []))),
  ]
  const types = [...new Set(catalog.map(({ card }) => card.type))]
  const actions = WorkbenchEditSchema.options
    .map((action) => action.shape.op.value)
    .filter((op) => op !== 'removeHidden')
  const card = z.strictObject({
    type: z.enum(types),
    props: z.strictObject({
      key: z.enum(keys).optional(),
      scope: z.enum(scopes),
      width: metric.width,
      range: metric.range,
    }),
  })
  const item = z.strictObject({ id: z.string().max(64), card })
  const op = z.strictObject({
    op: z.enum(actions),
    id: item.shape.id.optional(),
    card: card.optional(),
    index: z.int().nonnegative().max(23).optional(),
    width: metric.width.optional(),
    range: workbenchProps.Board.shape.range.optional(),
    cards: z.array(item).max(24).optional(),
  })
  return [
    catalogTool,
    read,
    {
      name: editLayout,
      riskTier: 'preference' as const,
      description:
        layoutInstructions +
        '只调整本人首页布局。先读后改，尽量一次提交所有 edits，完整校验后自动保存。仅发送操作所需字段。add(id,card,index?)，replace(id,card)完整替换单卡，remove(id)，resize(id,width)，move(id,index)，range(range)改变共享周期。index 从 0 开始。仅 Metric 必填 key。保留未涉及项和统计范围。新 id 用不含业务信息的短英文编号。目标有歧义先询问，目录外能力说明不支持。' +
        '仅明确要求整页重建时用 rebuild(cards:[{id,card}])，同时传 rebuild=true。重名卡不明确时仅传 ask={id:其中一张卡的标识,operation:操作}，用户回复后仅传 ordinal（从1开始）。' +
        '需要继续编辑草稿才传 more=true，最后一次省略。禁止代办业务操作。',
      schema: z.toJSONSchema(
        z
          .strictObject({
            edits: z.array(op).min(1).max(24).optional(),
            more: z.boolean().optional(),
            rebuild: z.boolean().optional(),
            ...askLayout.shape,
            ...chooseLayout.shape,
          })
          .partial(),
      ),
    },
  ]
}

export type WorkbenchDraft = {
  base: WorkbenchView
  edits: WorkbenchEdits
  definition: WorkbenchView['definition']
  complete: boolean
}

const layoutLabels = [
  ['登录成功率', 'loginSuccessRate'],
  ['活跃用户', 'activeUsers'],
  ['操作次数', 'operations'],
  ['异步健康', 'asyncHealthRate'],
  ['趋势图', 'Trend'],
  ['客户端分布', 'Distribution'],
  ['模块排行', 'Modules'],
  ['最近活动', 'Activities'],
  ['健康雷达', 'Radar'],
] as const

type LayoutClarification = {
  type: 'layout'
  ids: string[]
  operation: 'remove' | 'widen' | 'narrow' | 'moveFirst' | 'full'
}

function layoutCandidates(definition: WorkbenchView['definition'], key: string) {
  return workbenchEntries(definition).flatMap(({ id, card }, index) =>
    (card.type === 'Metric' ? card.props.key : card.type) === key
      ? [{ id, position: index + 1 }]
      : [],
  )
}

export function layoutClarification(input: unknown, definition: WorkbenchView['definition']) {
  const question = askLayout.safeParse(input).data?.ask
  if (!question) {
    return
  }
  for (const [label, key] of layoutLabels) {
    const candidates = layoutCandidates(definition, key)
    if (candidates.length < 2 || !candidates.some(({ id }) => id === question.id)) {
      continue
    }
    const choices = candidates.map(
      ({ position }, index) => '第' + (index + 1) + '张（工作台位置 ' + position + '）',
    )
    return {
      question: '工作台有多张' + label + '卡片。要调整' + choices.join('、') + '中的哪一张？',
      goal: {
        type: 'layout' as const,
        ids: candidates.map(({ id }) => id),
        operation: question.operation,
      },
    }
  }
}

export function resumeLayout(
  goal: LayoutClarification & { revision: number },
  ordinal: number,
  draft: WorkbenchDraft,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  const { base } = draft
  if (
    goal.revision !== base.revision ||
    draft.edits.length ||
    !Number.isInteger(ordinal) ||
    ordinal < 1 ||
    ordinal > goal.ids.length ||
    goal.ids.length < 2 ||
    !layoutLabels.some(([, key]) => {
      const current = layoutCandidates(base.definition, key)
      return (
        current.length === goal.ids.length &&
        current.every(({ id }, index) => id === goal.ids[index])
      )
    })
  ) {
    throw new Error('工作台版本或候选卡片已变化，请重新确认')
  }
  const edit = layoutEdit(base.definition, goal.ids[ordinal - 1]!, goal.operation)
  return stageEdits(draft, { edits: [edit] }, caps)
}

function layoutEdit(
  definition: WorkbenchView['definition'],
  id: string,
  operation: LayoutClarification['operation'],
): Extract<WorkbenchEdit, { op: 'remove' | 'move' | 'resize' }> {
  const card = definition.elements[id]
  if (!card || card.type === 'Board' || card.type === 'Hidden') {
    throw new Error('卡片不可用')
  }
  switch (operation) {
    case 'remove':
      return { op: 'remove', id }
    case 'moveFirst':
      return { op: 'move', id, index: 0 }
    case 'full':
      return { op: 'resize', id, width: 'full' }
    case 'widen':
    case 'narrow': {
      const widths = workbenchProps.Metric.shape.width.options
      const width = widths[widths.indexOf(card.props.width) + (operation === 'widen' ? 1 : -1)]
      if (!width) {
        throw new Error('卡片宽度已达边界')
      }
      return { op: 'resize', id, width }
    }
  }
}

export function describeLayout(draft: WorkbenchDraft, input: unknown) {
  const { ids } = ReadLayoutSchema.parse(input)
  const { definition } = draft
  const cards = workbenchEntries(definition).flatMap(({ id, card }, index) =>
    card.type === 'Hidden' || (ids && !ids.includes(id)) ? [] : [{ id, index, ...card }],
  )
  return { range: workbenchBoard(definition).props.range, cards, readOnly: draft.base.readOnly }
}

export function stageLayout(
  draft: WorkbenchDraft,
  input: unknown,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  return stageEdits(draft, editSchema.parse(input), caps)
}

function stageEdits(
  draft: WorkbenchDraft,
  input: z.infer<typeof editSchema>,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  const { edits, more } = input
  const combined = WorkbenchEditsSchema.parse([...draft.edits, ...edits])
  if (
    draft.base.readOnly ||
    combined.some(
      (edit) =>
        edit.op === 'removeHidden' ||
        (edit.op === 'rebuild' && (!input.rebuild || combined.length !== 1 || more)),
    )
  ) {
    throw new Error('当前请求不能这样修改工作台')
  }
  const definition = applyWorkbenchEdits(draft.base.definition, combined, caps)
  return { ...draft, definition, edits: combined, complete: !more }
}
