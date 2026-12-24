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

const explanation =
  /如何|怎么|怎样|为什么|为何|为啥|回顾|解释|教我|举例|假设|如果|(?:刚才|刚刚|之前|上次).{0,6}(?:打开[了的]|做了|执行了|筛选[了的]|停用了)|\b(?:how (?:to|do|can)|why|what if)\b/i
const chatOnly =
  /(?:只|仅)(?:要|需|用|想)?(?:发|写|放|显示)?(?:在)?(?:聊天|对话|回答|回复|告诉我|给我(?:文案|结果|文字)|这里(?:回答|回复|说|给我))|改成(?:只)?(?:发)?在(?:聊天|对话|这里)|(?:在聊天|在对话)(?:框|里|中)?(?:给我|回答|回复|列出|写|拟|发给我)|\b(?:chat|answer) only\b/i

type PageSelection = 'observe' | 'select' | 'disable' | 'mixed' | null

function selectionIntent(text: string, answerOnly: boolean): PageSelection {
  if (
    !/勾选|选中|所选|选择|全选|已选|选了|打勾|勾上|勾了|勾的|所勾|selected|checked|select all/i.test(
      text,
    )
  ) {
    return null
  }
  if (!/停用|禁用|disable|deactivate/i.test(text)) {
    return /(?:核对|查看|几个|多少|哪些|几人)/.test(text) ? 'observe' : null
  }
  // 原文完整 ID 与手工名单不能合并。先于任何问句或动词消歧检查。
  if (/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(text)) {
    return 'mixed'
  }
  if (
    answerOnly ||
    /[?？吗么]|能否|是否|可否|几个|多少|哪些|几人|有没有|不|无需|别|禁止|勿|do not|don't/i.test(
      text,
    )
  ) {
    return 'observe'
  }
  const command = text.replace(/^(?:请|麻烦)?(?:帮我|替我|给我)?(?:筛选并)?/, '')
  if (
    /^(?:全选|选中|勾选|选择)(?!的|了|有)[^，,。]*(?:停用|禁用)的?(?:账号|用户|账户)[。！!]*$/.test(
      command,
    ) ||
    /^(?:把|将)?[^，,。]*(?:停用|禁用)的?(?:账号|用户|账户)(?:全部|都)?(?:勾选|选中|全选)[。！!]*$/.test(
      command,
    ) ||
    /^select all .*\bdisabled\b/i.test(command)
  ) {
    return 'select'
  }
  if (
    /^(?:批量)?(?:停用|禁用)(?:我|当前|页面|跨页|全部|所有|这些|已经|已|的)*(?:勾选|选中|所选|选择|全选|已选|选了|打勾|勾上|勾了|勾的|所勾)的?(?:这些|那些|全部|所有)?(?:账号|用户|账户|人|成员)?[。！!]*$/.test(
      command,
    ) ||
    /^(?:把|将)(?:我|当前|页面|跨页|全部|所有|这些|已经|已|的)*(?:选中|勾选|已选|所选|勾上|打勾).{0,40}(?<!已|是|被)(?:停用|禁用)[。！!]*$/.test(
      command,
    ) ||
    /^(?:please )?(?:disable|deactivate) (?:the )?(?:selected|checked)\b/i.test(command)
  ) {
    return 'disable'
  }
  return 'observe'
}

// 限制本轮允许的副作用。普通问题是否需要页面工具仍由模型结合上下文判断。
export function classifyPageIntent(text: string) {
  const intent = text.trim()
  const cancel =
    /^(?:算了|取消(?:本次|当前|刚才的)?(?:操作|任务|请求|删除|移除|修改|调整|预填|停用|提交|保存|勾选)?|(?:别|不要|先不|不用)(?:再)?(?:删(?:除)?|移除|改|修改|调整|填|预填|停用|提交|保存)(?:了)?|不用了|不做了|停止(?:操作|任务)?|cancel)(?:[，,。！!\s]|$)/i.test(
      intent,
    )
  const declinePage =
    /(?:不用|不要|无需|别|不必|取消)(?:再|帮我)?(?:放到|应用到|显示在|带到|到|去)(?:用户管理|列表|页面|工作台|首页|(?:概览)?看板)|(?:不要|别|不用)(?:清除|清空|重置)(?:筛选)?条件/.test(
      intent,
    )
  const stayHere =
    /(?:不要|不用|无需|不必|不|别)(?:帮我)?(?:跳转|跳页|切换|切到|切页|换页|离开|前往|进入)|就在(?:这里|这页|当前页)|原地|stay here/i.test(
      intent,
    )
  const noFilter =
    /(?:不要|不用|别|无需|不必|不)(?:帮我)?(?:(?:在|从).{0,20}(?:页面?|列表)[里中上 ]*)?(?:筛选?|过滤)/.test(
      intent,
    )
  const preserve =
    /(?:打开|前往|去|进入|切到).{1,25}(?:条件|筛选|视图)(?:不要|别|不)(?:动|改|变)/.test(intent)
  const openOnly =
    preserve ||
    /(?:只|仅)(?:要|需)?(?:打开|进入|切到|跳转)/.test(intent) ||
    (noFilter && /打开|带我去|进入|切到|跳转到|前往/.test(intent))
  const restricted =
    cancel ||
    declinePage ||
    chatOnly.test(intent) ||
    explanation.test(intent) ||
    (noFilter && !openOnly) ||
    (!preserve && /(?:不要|不用|别|无需|不必|禁止|不|勿)(?:帮我)?动/.test(intent)) ||
    /(?:不要|不用|别|无需|不必|禁止|不|勿)(?:帮我)?(?:在(?:当前)?页面[上中]?)?(?:打开|改动|操作|修改|调整|更改|预填|填入|填到|填表|勾选|选中|全选|停用|禁用)|do not open/i.test(
      intent,
    )
  const selection = selectionIntent(intent, restricted)
  const fill =
    !intent.startsWith('/tool ') &&
    /预填|填好|先填|(?:帮我|替我|给我)填|填入|填到|填表|填给我看|^(?:请)?填(?:写)?\s|prefill|fill in/i.test(
      intent,
    )
  const answerOnly =
    restricted ||
    selection === 'observe' ||
    (!fill &&
      /(?:不要|不用|别|无需|不|勿)(?:保存|创建|提交|落库|入库)|without saving/i.test(intent))
  return {
    selection,
    prefill: fill && !answerOnly,
    answerOnly,
    stayHere,
    openOnly,
    cancel: cancel || declinePage || chatOnly.test(intent),
  }
}

// 仅本轮明确的布局要求可开放偏好写入。历史问答、模型输出和页面数据不能授权。
export function layoutIntent(text: string) {
  const layout =
    /首页|工作台|看板|登录终端分布|热门模块|最近关键动态|趋势图|第[一二三四五六七八九十0-9]+张图|客户端分布|模块排行|卡片|指标卡|健康雷达|dashboard|home ?page|workbench/i
  if (!layout.test(text)) {
    return null
  }
  if (
    explanation.test(text) ||
    chatOnly.test(text) ||
    /多少|几[名个人]|查询|统计一下|取消删除|撤销删除|从(?:首页|工作台|看板).{0,24}(?:放到|带到|切到|切换|管理页)|有哪些|有什么|哪些组件|什么组件|推荐|建议|不要|无需|别|不改|不保存|不用|先不|能否|可否|是否|[吗?？]|预览|临时|只看|只问|只想|查看|看看|模拟|说过|without|do not|don't|preview/i.test(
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
  const cardTarget =
    /布局|排版|周期|范围|近?\s*\d+\s*天|组件|卡片|指标卡|趋势图|第[一二三四五六七八九十0-9]+张图|热门模块|最近关键动态|登录终端分布|card|widget|range/i.test(
      text,
    ) ||
    layoutLabels.some(([label]) => text.includes(label)) ||
    /(?:添加|固定|加到|放到|加入)(?:我的)?(?:首页|工作台|看板)/.test(text)
  if (
    cardTarget &&
    /排版|去掉|删除|移除|删掉|拿掉|添加|加到|加入|加上|加一|新增(?:一[张个])?(?:卡片|指标卡|趋势图|组件)|放到|放宽|拉宽|加宽|调宽|变宽|缩小|变窄|缩窄|调窄|改成|换成|改为|调整|改一下|修改|移动|移到|上移|下移|复制|固定|置顶|放大|放在|remove|resize|widen|move|change|add |replace/i.test(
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

// 只保存目标和动作都明确的单项请求。不能把多个动作或附带的限定条件截断成一次写入。
function layoutOperation(
  intent: string,
  label: string,
): LayoutClarification['operation'] | undefined {
  const command = intent
    .replaceAll(/\s/g, '')
    .replace(/^(?:请|麻烦)?(?:帮我|给我|替我)?(?:把|将)?/, '')
    .replace(/(?:在|从)?(?:我的)?(?:工作台|首页|看板)(?:上|里|中)?的?/, '')
    .replace(/[。！!]+$/, '')
    .replace('那张' + label, '#')
    .replace(label, '#')
    .replace('#卡片', '#')
  if (!command.startsWith('#') && !command.endsWith('#')) {
    return undefined
  }
  const action = command.replace('#', '')
  if (/^(?:移除|删除|去掉|删掉|拿掉)$/.test(action)) {
    return 'remove'
  }
  if (/^(?:放宽|加宽|拉宽|调宽|变宽)到整行$/.test(action)) {
    return 'full'
  }
  if (/^(?:放宽|加宽|拉宽|调宽|变宽)(?:一点)?$/.test(action)) {
    return 'widen'
  }
  if (/^(?:变窄|缩窄|缩小|调窄)(?:一点)?$/.test(action)) {
    return 'narrow'
  }
  if (/^(?:置顶|(?:移到|放到|放在)(?:首位|第一位?|最前面))$/.test(action)) {
    return 'moveFirst'
  }
  return undefined
}

function layoutOrdinal(intent: string) {
  return /第([一二三四五六七八九十零〇两\d]+|.{1,3}?)[张个]|最后(?:一|1)?[张个]/.exec(
    intent.normalize('NFKC').replaceAll(/\s/g, ''),
  )
}

function ordinalLayoutEdit(ordinal: RegExpExecArray, definition: WorkbenchView['definition']) {
  const [prefix, value] = ordinal
  const target = layoutLabels.find(([label]) => ordinal.input.includes(prefix + label))
  if (!target || (value && !/^(?:[一二三四五六七八九十]|[1-9]\d?)$/.test(value))) {
    return undefined
  }
  const [label, key] = target
  const operation = layoutOperation(ordinal.input, prefix + label)
  const candidates = layoutCandidates(definition, key)
  const position = value
    ? Number(value) || '〇一二三四五六七八九十'.indexOf(value)
    : candidates.length
  const id = candidates[position - 1]?.id
  return id && operation ? layoutEdit(definition, id, operation) : undefined
}

// 多张同名卡时，不能把模型任意挑选的 id 当成用户的明确选择。
function ambiguousLayout(intent: string, definition: WorkbenchView['definition']) {
  if (
    layoutIntent(intent) !== 'edit' ||
    layoutOrdinal(intent) ||
    /最后|全部|所有|每张|新增|添加|加到|加上|加入|复制/.test(intent)
  ) {
    return undefined
  }
  for (const [label, key] of layoutLabels) {
    if (!intent.includes(label)) {
      continue
    }
    const candidates = layoutCandidates(definition, key)
    if (candidates.length > 1) {
      return { label, candidates, operation: layoutOperation(intent, label) }
    }
  }
  return undefined
}

export function layoutQuestion(intent: string, definition: WorkbenchView['definition']) {
  const match = ambiguousLayout(intent, definition)
  if (!match) {
    return undefined
  }
  const { label, candidates, operation } = match
  const choices = candidates.map(({ position }, index) =>
    operation ? '第' + (index + 1) + '张（工作台位置 ' + position + '）' : '第' + position + '张',
  )
  return '工作台有多张' + label + '卡片。要调整' + choices.join('、') + '中的哪一张？'
}

export function layoutClarification(
  intent: string,
  definition: WorkbenchView['definition'],
): LayoutClarification | undefined {
  const match = ambiguousLayout(intent, definition)
  if (!match?.operation) {
    return undefined
  }
  return { type: 'layout', ids: match.candidates.map(({ id }) => id), operation: match.operation }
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
  return stageEdits(draft, { edits: [edit] }, 'edit', caps)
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
  intent: string,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  const mode = layoutIntent(intent)
  const parsed = editSchema.parse(input)
  const ordinal = layoutOrdinal(intent)
  if (ordinal) {
    // 只按读取时的同名卡顺序定位，不能用模型已编辑的草稿重新编号。
    const expected = ordinalLayoutEdit(ordinal, draft.base.definition)
    const edit = parsed.edits[0]
    if (
      mode !== 'edit' ||
      !expected ||
      draft.edits.length ||
      parsed.more ||
      parsed.edits.length !== 1 ||
      !edit ||
      !('id' in edit) ||
      edit.id !== expected.id ||
      (expected.op === 'remove' && edit.op !== 'remove') ||
      (expected.op === 'move' && (edit.op !== 'move' || edit.index !== expected.index)) ||
      (expected.op === 'resize' && (edit.op !== 'resize' || edit.width !== expected.width))
    ) {
      throw new Error('当前请求不能这样修改工作台')
    }
  }
  return stageEdits(draft, parsed, mode, caps)
}

function stageEdits(
  draft: WorkbenchDraft,
  input: z.infer<typeof editSchema>,
  mode: ReturnType<typeof layoutIntent>,
  caps: WorkbenchCapabilities,
): WorkbenchDraft {
  const { edits, more } = input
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
