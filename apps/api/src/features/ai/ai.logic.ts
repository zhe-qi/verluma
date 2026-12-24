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
  type WorkbenchEdits,
  type WorkbenchView,
} from '@verluma/contract'

export const layoutInstructions = [
  '本轮只处理本人的工作台偏好。先 readWorkbench 获取当前布局，目标清晰时必须调用 editWorkbench。仅服务端回执能确认结果。',
  '用户说“把它加到首页”时，从最近可见的用户问题与查询结果确定指标、范围和周期，新建固定周期的卡片。已有跟随共享周期的同名卡也要保留。不要保存统计数值。',
  '只调整某张卡片的周期时用 replace 保留该卡的其他属性。若无法唯一定位或能力不支持，则停止编辑并询问。',
].join('\n')

export const listComponents = 'listWorkbenchComponents'
export const readLayout = 'readWorkbench'
export const editLayout = 'editWorkbench'

const ReadLayoutSchema = z.strictObject({
  ids: z.array(z.string().max(64)).max(24).optional(),
})
const editSchema = z.strictObject({ edits: WorkbenchEditsSchema, more: z.boolean().optional() })

// 仅本轮明确的布局要求可开放偏好写入。历史问答、模型输出和页面数据不能授权。
export function layoutIntent(text: string) {
  const layout =
    /首页|工作台|看板|登录终端分布|热门模块|最近关键动态|趋势图|第[一二三四五六七八九十0-9]+张图|客户端分布|模块排行|卡片|指标卡|健康雷达|dashboard|home ?page|workbench/i
  if (!layout.test(text)) {
    return null
  }
  if (
    /有哪些|有什么|哪些组件|什么组件|推荐|建议|不要|无需|别改|别动|不改|不保存|不用|先不|如何|怎么|能否|可否|是否|支持吗|可以吗|[?？]|假设|如果|预览|临时|只看|只问|只想|模拟|举例|解释|教我|how (to|do|can)|without|do not|don't|preview|what if/i.test(
      text,
    )
  ) {
    return 'read'
  }
  if (
    /重建|重新设计|生成|设计|重做|打造|定制|搭建|清空|rebuild|redesign|generate|create (a |my )?(new )?dashboard/i.test(
      text,
    )
  ) {
    return 'rebuild'
  }
  if (
    /排版|去掉|删除|移除|删掉|拿掉|添加|加到|加入|加上|加一|新增|放到|放宽|拉宽|加宽|缩小|变窄|改成|换成|改为|调整|改一下|修改|移动|移到|上移|下移|复制|固定|置顶|调整|放大|放在|remove|resize|widen|move|change|add |replace/i.test(
      text,
    )
  ) {
    return 'edit'
  }
  return 'read'
}

export function layoutTools(text: string, allowed: ReadonlySet<string>) {
  const mode = layoutIntent(text)
  if (!allowed.has('ai:use')) {
    return []
  }
  if (!mode || mode === 'read') {
    return [
      {
        name: listComponents,
        riskTier: 'read' as const,
        description:
          '询问有哪些组件、工作台当前展示什么或推荐看什么时先调用。返回本人可用的概览看板组件目录、用途和当前布局。目录不会另行展示，请直接列出组件，区分可添加与已展示，按业务目标推荐并说明原因，不虚构目录外能力。查数值用 queryDashboardStats。',
        schema: z.toJSONSchema(z.strictObject({})),
      },
    ]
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
    .filter((op) => op !== 'removeHidden' && (op !== 'rebuild' || mode === 'rebuild'))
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
    ...(mode === 'rebuild' ? { cards: z.array(item).max(24).optional() } : {}),
  })
  return [
    read,
    {
      name: editLayout,
      riskTier: 'preference' as const,
      description:
        '只调整本人首页布局。先读后改，尽量一次提交所有 edits，完整校验后自动保存。仅发送操作所需字段。add(id,card,index?)，replace(id,card)完整替换单卡，remove(id)，resize(id,width)，move(id,index)，range(range)改变共享周期。index 从 0 开始。仅 Metric 必填 key。保留未涉及项和统计范围。新 id 用不含业务信息的短英文编号。目标有歧义先询问，目录外能力说明不支持。' +
        (mode === 'rebuild' ? '整页重建用 rebuild(cards:[{id,card}])。' : '') +
        '需要继续编辑草稿才传 more=true，最后一次省略。禁止代办业务操作。',
      schema: z.toJSONSchema(
        z.strictObject({ edits: z.array(op).min(1).max(24), more: z.boolean().optional() }),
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

// 多张同名卡时，不能把模型任意挑选的 id 当成用户的明确选择。
export function layoutQuestion(intent: string, definition: WorkbenchView['definition']) {
  if (
    layoutIntent(intent) !== 'edit' ||
    /第.{1,3}张|第一|最后|全部|所有|每张|新增|添加|加到|加上|加入|复制/.test(intent)
  ) {
    return undefined
  }
  const entries = workbenchEntries(definition)
  for (const [label, key] of [
    ['登录成功率', 'loginSuccessRate'],
    ['活跃用户', 'activeUsers'],
    ['操作次数', 'operations'],
    ['异步健康', 'asyncHealthRate'],
    ['趋势图', 'Trend'],
    ['客户端分布', 'Distribution'],
    ['模块排行', 'Modules'],
    ['最近活动', 'Activities'],
    ['健康雷达', 'Radar'],
  ] as const) {
    if (!intent.includes(label)) {
      continue
    }
    const positions = entries.flatMap(({ card }, index) =>
      (card.type === 'Metric' ? card.props.key : card.type) === key ? [index + 1] : [],
    )
    if (positions.length > 1) {
      return '工作台有多张' + label + '卡片。要调整第' + positions.join('、第') + '张中的哪一张？'
    }
  }
  return undefined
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
  intent: string,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  const mode = layoutIntent(intent)
  const { edits, more } = editSchema.parse(input)
  const combined = WorkbenchEditsSchema.parse([...draft.edits, ...edits])
  if (
    !mode ||
    mode === 'read' ||
    draft.base.readOnly ||
    combined.some(
      (edit) => edit.op === 'removeHidden' || (edit.op === 'rebuild' && mode !== 'rebuild'),
    )
  ) {
    throw new Error('当前请求不能这样修改工作台')
  }
  const definition = applyWorkbenchEdits(draft.base.definition, combined, caps)
  return { ...draft, definition, edits: combined, complete: !more }
}
