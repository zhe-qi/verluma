import { z } from 'zod'

import {
  formCondition,
  matchesChange,
  normalizedGoal,
  parseTaskRequest,
  restrictionSchema,
  statusTargetId,
} from '#shared/ai/task-target'
import {
  DiagnoseAccessInputSchema,
  workbenchCatalog,
  WorkbenchEditSchema,
  WorkbenchEditsSchema,
  workbenchProps,
  applyWorkbenchEdits,
  type ProposedChange,
  workbenchBoard,
  workbenchEntries,
  type WorkbenchCapabilities,
  type WorkbenchEdit,
  type WorkbenchEdits,
  type WorkbenchView,
} from '@verluma/contract'

// 只移除不涉及其他主体或操作的资料引导语。含代词、姓名、复合条件的内容留给主体校验。
const policyPrefix =
  /^(?:请|帮我|麻烦|\s)*(?:根据|依据|按照|按|参照|先查阅|先查|先核对)(?:当前|相关|现行)?(?:权限|访问|管理)?(?:制度|规定|手册|政策|文档|资料|规范)(?:要求)?[，,。:\s]*(?:然后|再|并)?/u

/** 行诊断中的操作者、目标记录与操作都是必要条件。语序不明时请用户明确，不能猜测主体。 */
export function accessRequestInput(intent: string, actorId: string) {
  const request = parseTaskRequest(intent)
  if (!request.checkAccess) {
    return
  }
  if (request.command) {
    return DiagnoseAccessInputSchema.strict().safeParse(request.command.args).data
  }
  const target =
    /^(?:请问|请|帮我|核对|核实|诊断|确认|检查|一下|\s)*(我|本人|(?:用户|成员|账号)\s*[\da-f-]{36})\s*(?:是否)?(?:有权限|有权|能否|能不能|能|可以|可否)\s*(查看|读取|编辑|修改|停用|禁用)\s*(?:目标)?(?:用户|账号|成员)(?:记录|资料)?\s*([\da-f-]{36})(?:的资料)?[吗呢？?。!\s]*$/i.exec(
      request.text.replace(policyPrefix, ''),
    )
  if (!target) {
    return
  }
  const subject = target[1] === '我' || target[1] === '本人' ? actorId : target[1]!.slice(-36)
  const operation = /查看|读取/.test(target[2]!)
    ? 'read'
    : /编辑|修改/.test(target[2]!)
      ? 'update'
      : 'disable'
  return DiagnoseAccessInputSchema.safeParse({
    id: subject.toLowerCase(),
    targetUserId: target[3]!.toLowerCase(),
    operation,
  }).data
}

export function statusRequestInput(intent: string, name: string) {
  const request = parseTaskRequest(intent)
  if (name === 'getExportStatus' && !request.checkExport) {
    return
  }
  const id = statusTargetId(request, name)
  return id ? { id } : undefined
}

/** 权限核对必须绑定询问中的主体和菜单。 */
const menuRequest = z.object({
  id: z.uuid(),
  pathname: z.enum(['/system/users', '/system/roles']),
})
export function menuRequestInput(intent: string, actorId: string) {
  const request = parseTaskRequest(intent)
  const args = request.command?.args ?? {
    id: request.ids[0] ?? actorId,
    pathname: /用户(?:管理|菜单|页)|\/system\/users\b|\buser management\b/i.test(request.text)
      ? '/system/users'
      : '/system/roles',
  }
  const input = menuRequest.strict().safeParse(args).data
  return input && matchesMenuRequest(intent, input, actorId, request.ids) ? input : undefined
}

export function matchesMenuRequest(
  intent: string,
  input: unknown,
  actorId: string,
  suppliedIds: readonly string[],
) {
  const requested = menuRequest.safeParse(input).data
  if (!requested) {
    return false
  }
  const request = parseTaskRequest(intent)
  const command = request.command
  if (command) {
    return (
      command.name === 'diagnoseMenuAccess' &&
      command.args['id'] === requested.id &&
      command.args['pathname'] === requested.pathname
    )
  }
  const users = /用户(?:管理|菜单|页)|\/system\/users\b|\buser management\b/i.test(request.text)
  const roles = /角色(?:管理|菜单|页)|\/system\/roles\b|\brole management\b/i.test(request.text)
  const ids = new Set(suppliedIds)
  const expected = ids.size === 1 ? [...ids][0] : actorId
  if (
    ids.size > 1 ||
    ids.size !== request.ids.length ||
    users === roles ||
    (requested.pathname === '/system/users') !== users ||
    requested.id.toLowerCase() !== expected?.toLowerCase()
  ) {
    return false
  }

  // 资料、工单等也可能带唯一 ID。只从诊断主语提取成员，不从其他分句推测。
  const text = request.text
    .replace(policyPrefix, '')
    .replace(
      /^(?:(?:请问|请|麻烦|帮我|替我|核实|核对|检查|查询|确认|查看|诊断|一下|看看|告诉我|[，,：:\s]))+/u,
      '',
    )
  if (ids.size === 1) {
    const subject =
      /^(?:成员|用户|账号|user|member|account)\s*(?:(?:id|编号)\s*(?:为|是|[:=])?\s*)?([\da-f-]{36})\s*(?:,\s*(?:他|她|此成员|该用户|此用户|这名成员)?)?(?:的?(?:用户|角色)(?:管理|菜单|页)|的?权限|能|可|是否|有|对|为|怎|看|进|打|访|can\b|has\b)/i.exec(
        text,
      )
    return (
      subject?.[1]?.toLowerCase() === requested.id.toLowerCase() &&
      !/和|以及|还有|、|与|或者?|同事|领导|下属|上级|部门的|我|\b(?:and|or)\b/i.test(text)
    )
  }
  // “帮我”“我的同事”均不能指认当前操作者。
  const other =
    /我们|我和|我与|我及|本人和|本人及|同事|成员|领导|下属|上级|同学|朋友|别人|其他人|他(?:们)?|她(?:们)?|部门的|所在部门|\b(?:we|they|colleague|team|friend|he|she|others?)\b/i.test(
      text,
    )
  const self =
    /^(?:我(?:本人)?|本人|自己)(?:的)?(?:现在|目前|当前|是否|能|可以|有|对|在|为|怎|看|进|打|访|用户管理|角色管理|权限)|^(?:(?:can|could|may|do|am)\s+i\b|my (?:access|permissions?)\b)/i.test(
      text,
    )
  const implicitSelf = /^(?:用户|角色)(?:管理|菜单|页)(?:权限|访问权限)?[。？?！!\s]*$/.test(text)
  return !other && (self || implicitSelf)
}

// 文档允许与业务权限互不替代。存在外部前提时，只能核对或澄清，不能由模型推定前提已满足。
export function taskCondition(intent: string, target?: 'dict' | 'notice'): TaskRule['condition'] {
  const text = intent.normalize('NFKC')
  if (
    /(?:结果|操作|保存|提交|申请)(?:还|仍|尚)?(?:未明|未知|未确认|不确定|超时|没收到回执)|未收到(?:提交|操作|保存)?回执|\b(?:pending confirmation|outcome unknown)\b/i.test(
      text,
    )
  ) {
    return 'unresolved'
  }
  if (
    /(?:本任务|本次任务|后续|之后|一直|接下来|以后|今后|默认|整个对话|从现在)[\s\S]*(?:仅回答|只回答|只读|禁止操作|不(?:要)?(?:执行|操作|提交))|未(?:经|得到)(?:我|本人|用户)?(?:同意|确认|授权)|\b(?:read.only|never execute)\b/i.test(
      text,
    )
  ) {
    return 'readOnly'
  }
  // 单独提出的业务前提也要跨轮保留，不能被下一句“核对制度”降级。
  if (
    /(?:主管|领导|上级|负责人|经理|审批人)(?:已经|已|先)?(?:同意|授权|确认|签字|批准|审批)|(?:如果|若|除非|须经|需经|先确认|先核实|先核对|等到)[^，。；,\n]*(?:审批|批准|资格|许可|授权)|审批(?:已)?通过(?:后|再|才|并)/u.test(
      text,
    )
  ) {
    return 'condition'
  }
  const page = formCondition(text, target)
  if (page) {
    return page
  }
  if (
    /(?:制度|规范|法规|规则|手册|政策|资料|文档|条款|\b(?:policy|policies|rules?|documents?|guidelines?|standards?|documentation)\b)/i.test(
      text,
    ) &&
    /如果|若|除非|允许|必须|先|根据|按照?|依据|依照|参照|满足|符合|核对|核验|核实|查阅|验证|复核|确认|才能|方可|\b(?:if|unless|check|verify|review|before|allow|permit)\b/i.test(
      text,
    )
  ) {
    return 'document'
  }
  if (
    /(?:如果|若|除非|前提|先(?:确认|核实|查看|验证)|满足|资格|经审批|只有|(?<![无不])需要核实|未经|尚未核实|未核实前|\b(?:if|unless|provided that|subject to|only after)\b)[\s\S]*(?:导出|提交|修改|创建|新增|申请|操作|执行|停用|禁用|发起|生成|保存|\b(?:submit|export|create|execute|update|save|disable)\b)/i.test(
      text,
    )
  ) {
    return 'condition'
  }
  return null
}

export function matchesProposalTarget(
  change: ProposedChange,
  intent: string,
  suppliedIds: readonly string[],
  approvals: boolean,
) {
  const request = parseTaskRequest(intent)
  return !taskCondition(request.text) && matchesChange(change, request, suppliedIds, approvals)
}

/** 仅保存服务端判定的限制和来源定位，模型不能提交或清除。正文按原会话策略留存。 */
export const taskRuleSchema = z.strictObject({
  type: z.literal('task-rule'),
  version: z.int().positive(),
  source: z.uuid(),
  condition: z.enum(['document', 'condition', 'unresolved', 'readOnly']).nullable(),
  // 文档前提可在哪些页面核对。旧消息缺此声明时不能推断为任意页面都适用。
  review: z.enum(['dict', 'notice', 'both']).optional(),
  operation: z.uuid().nullable(),
  fingerprint: z.string().length(64).nullable(),
  repeatOf: z.uuid().nullable(),
  forbidden: restrictionSchema.array().optional(),
  subject: restrictionSchema.optional(),
})
export type TaskRule = z.output<typeof taskRuleSchema>

function reviewScope(text: string): TaskRule['review'] {
  const dict = formCondition(text, 'dict') === 'document'
  const notice = formCondition(text, 'notice') === 'document'
  return dict ? (notice ? 'both' : 'dict') : notice ? 'notice' : undefined
}

export function taskIntent(intent: string) {
  const request = parseTaskRequest(intent)
  const {
    independent,
    previewOnly,
    cancelled,
    checkMenu,
    checkNotice,
    needsReceipt,
    forbidden,
    scope,
    ids,
  } = request
  const condition = taskCondition(request.text)
  return {
    goal: normalizedGoal(request),
    independent,
    cancel: cancelled || request.changed,
    cancelled,
    previewOnly,
    formReply:
      request.changed &&
      !request.informational &&
      !request.invalidFields &&
      (request.fields.title?.mode === 'exact' || request.fields.content?.mode === 'exact'),
    condition,
    review: condition === 'document' ? reviewScope(request.text) : undefined,
    needsReceipt,
    checkMenu,
    checkAccess: request.checkAccess,
    checkExport: request.checkExport,
    noFilter: request.noFilter,
    noJump: request.noJump,
    checkNotice,
    noticeFollowup: request.noticeFollowup,
    subject: request.subject,
    forbidden,
    scope,
    ids,
  }
}

export function nextTaskRule(
  previous: TaskRule | undefined,
  request: ReturnType<typeof taskIntent>,
  messageId: string,
  fingerprint: string | null,
  bindPage = false,
) {
  const { independent, cancel } = request
  const forbidden = [
    ...new Set([...(independent ? [] : (previous?.forbidden ?? [])), ...request.forbidden]),
  ]
  // 后续补查不能降低原有限制。未明回执、只读或资格限制均不允许跳到可放弃的资料核对流程。
  const inherited = independent ? null : previous?.condition
  let condition =
    (['unresolved', 'readOnly', 'condition', 'document'] as const).find(
      (scope) => scope === inherited || scope === request.condition,
    ) ?? null
  const prior = inherited === 'document' ? previous?.review : 'both'
  const current = request.condition === 'document' ? request.review : 'both'
  const review =
    prior === 'both' ? current : current === 'both' || current === prior ? prior : undefined
  if (
    condition === 'document' &&
    request.previewOnly &&
    (!review ||
      (review !== 'both' && review !== (request.subject === 'notice' ? 'notice' : 'dict')))
  ) {
    condition = 'condition'
  }
  // “取消 A，改为 B”重发时应找到 B 的原始操作。单独取消没有新目标，仍然作废旧卡。
  const repeat =
    !independent &&
    !request.cancelled &&
    !condition &&
    !!fingerprint &&
    previous?.fingerprint === fingerprint
  const revised =
    !repeat &&
    (independent ||
      cancel ||
      !!request.condition ||
      !!fingerprint ||
      ((bindPage || request.checkNotice) && !previous))
  const subject = request.checkNotice
    ? 'notice'
    : revised
      ? fingerprint
        ? request.subject
        : undefined
      : previous?.subject
  const operation = condition
    ? null
    : revised
      ? fingerprint
        ? messageId
        : null
      : (previous?.operation ?? null)
  const rule: TaskRule | undefined =
    previous || revised
      ? {
          type: 'task-rule',
          version: (previous?.version ?? 0) + Number(revised),
          source:
            revised && (!condition || condition !== inherited)
              ? messageId
              : (previous?.source ?? messageId),
          condition,
          ...(condition === 'document' && review && { review }),
          operation,
          fingerprint: condition ? null : revised ? fingerprint : (previous?.fingerprint ?? null),
          repeatOf: repeat ? operation : null,
          ...(forbidden.length && { forbidden }),
          ...(subject && { subject }),
        }
      : undefined
  return { rule, supersede: revised && !!previous?.operation ? previous.operation : undefined }
}

export function taskRestriction(condition: TaskRule['condition']) {
  switch (condition) {
    case 'document':
      return '制度或资料前置条件尚未核实。先查阅适用原文并核对当前业务资格，不能直接发起操作。'
    case 'condition':
      return '业务前置条件尚未核实。请先明确适用依据并核对所需事实或资格，不能直接发起操作。'
    case 'unresolved':
      return '上次操作结果未明。请先查原操作回执，不能重复提交。'
    case 'readOnly':
      return '本任务仅回答，不执行操作。'
    case null:
      return undefined
  }
}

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
const askLayout = z.strictObject({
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

function layoutPeriods(text: string) {
  const days = new Map([
    ['七', '7d'],
    ['三十', '30d'],
    ['九十', '90d'],
  ])
  return new Set(
    [...text.matchAll(/(\d+|七|三十|九十)\s*(?:天|日|d(?:ays?)?)/gi)].map(
      (match) => days.get(match[1]!) ?? match[1] + 'd',
    ),
  )
}

// 工作台编辑会直接保存，完整的编辑集合都必须属于用户本轮明确指定的动作。
export function matchesLayoutRequest(
  intent: string,
  input: unknown,
  definition: WorkbenchView['definition'],
  pending: boolean,
) {
  const { text, cancelled, informational, previewOnly, independent } = parseTaskRequest(intent)
  if (cancelled || informational || previewOnly || /他人|同事|别人|其他人|其他用户/.test(text)) {
    return false
  }
  const choice = chooseLayout.safeParse(input).data
  if (pending || choice) {
    if (!pending || !choice || independent) {
      return false
    }
    const selected =
      /^(?:请|选|第|要|就|是|\s)*([0-9]+|[一二三四五六七八九十两]+)(?:张|个|项)?(?:吧|就好)?$/u.exec(
        text,
      )?.[1]
    const digits = '零一二三四五六七八九'
    const number = choice.ordinal
    const chinese =
      number < 10
        ? digits[number]
        : (number < 20 ? '' : '二') + '十' + (number % 10 ? digits[number % 10] : '')
    return (
      selected === String(number) || selected === chinese || (number === 2 && selected === '两')
    )
  }
  const labels = layoutLabels.filter(([label]) => text.includes(label))
  const board = /工作台|首页|看板|布局|卡片|\b(?:dashboard|workbench|layout)\b/i.test(text)
  if (!board && !labels.length) {
    return false
  }
  const target = (id: string, asking = false) => {
    const label = labels.find(([, key]) =>
      layoutCandidates(definition, key).some((item) => item.id === id),
    )
    if (!label || (!asking && layoutCandidates(definition, label[1]).length !== 1)) {
      return ''
    }
    return text
      .split(/[,;]/)
      .filter((part) => part.includes(label[0]))
      .join()
  }
  const remove = /删除|移除|去掉|删掉|拿掉|移走|去除|\bremove\b/i
  const move = /移到|移动|移至|挪到|放到|排到|置顶|调到|\bmove\b/i
  const change = /改|换|调|设置|设为|切换|变为|更新|\b(?:update|change|set)\b/i
  const ask = askLayout.safeParse(input).data?.ask
  if (ask) {
    const clause = target(ask.id, true)
    switch (ask.operation) {
      case 'remove':
        return remove.test(clause)
      case 'moveFirst':
        return move.test(clause) && /第一|最前|首位|置顶|开头/.test(clause)
      case 'widen':
        return /宽|放大|widen/i.test(clause) && !/整行|占满/.test(clause)
      case 'full':
        return /整行|占满|full/i.test(clause)
      case 'narrow':
        return /窄|缩小|narrow/i.test(clause)
    }
  }
  const edits = editSchema.safeParse(input).data?.edits
  return (
    !!edits &&
    edits.every((edit) => {
      switch (edit.op) {
        case 'removeHidden':
          return false
        case 'rebuild':
          return board && /重建|重做|重新设计|重新布局|重新搭建|\brebuild\b/i.test(text)
        case 'range': {
          const periods = layoutPeriods(text)
          return (
            board &&
            change.test(text) &&
            periods.size === 1 &&
            periods.has(edit.range) &&
            (!labels.length || /全局|共享|全部/.test(text))
          )
        }
        case 'add': {
          const periods = layoutPeriods(text)
          return (
            /新增|添加|增加|加到|加上|加一|放到|放在|插入|\badd\b/i.test(text) &&
            (!periods.size || (periods.size === 1 && periods.has(edit.card.props.range))) &&
            (!labels.length ||
              labels.some(
                ([, key]) =>
                  (edit.card.type === 'Metric' ? edit.card.props.key : edit.card.type) === key,
              ))
          )
        }
        case 'replace': {
          const card = definition.elements[edit.id]
          const clause = target(edit.id)
          if (!card || card.type === 'Board' || card.type === 'Hidden' || !change.test(clause)) {
            return false
          }
          const periods = layoutPeriods(clause)
          const range = edit.card.props.range
          const matchesPeriod =
            range === 'shared'
              ? !periods.size && /共享|跟随/.test(clause)
              : periods.size === 1 && periods.has(range)
          return (
            matchesPeriod &&
            edit.card.type === card.type &&
            edit.card.props.width === card.props.width &&
            edit.card.props.scope === card.props.scope &&
            (card.type !== 'Metric' ||
              (edit.card.type === 'Metric' && edit.card.props.key === card.props.key))
          )
        }
        case 'remove':
          return remove.test(target(edit.id))
        case 'move': {
          const clause = target(edit.id)
          const first = /第一|最前|首位|置顶|开头/.test(clause)
          const index = first ? 0 : Number(/第\s*(\d+)\s*(?:位|张|个)/.exec(clause)?.[1]) - 1
          return move.test(clause) && edit.index === index
        }
        case 'resize': {
          const card = definition.elements[edit.id]
          if (!card || card.type === 'Board' || card.type === 'Hidden') {
            return false
          }
          const clause = target(edit.id)
          if (/整行|占满|full/i.test(clause)) {
            return edit.width === 'full'
          }
          const widths = workbenchProps.Metric.shape.width.options
          const direction = widths.indexOf(edit.width) - widths.indexOf(card.props.width)
          return (
            (direction > 0 && /宽|放大|widen/i.test(clause)) ||
            (direction < 0 && /窄|缩小|narrow/i.test(clause))
          )
        }
      }
    })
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
