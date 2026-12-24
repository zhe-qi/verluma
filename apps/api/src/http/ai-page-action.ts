import { z } from 'zod'

import type { AiContextGroup } from '#features/ai/logic'
import type { AiPageCapability } from '#shared/ai-capabilities'
import {
  AiNavigationSchema,
  AiRouteContextSchema,
  RecordStatusSchema,
  type AiPageReadRequestSchema,
} from '@verluma/contract'

export const OPEN_PAGE = 'openPage'
export const APPLY_FILTERS = 'applyPageFilters'

const fields = z.strictObject({
  keyword: z.string().trim().min(1).max(100).optional(),
  status: RecordStatusSchema.optional(),
})
const filters = AiRouteContextSchema.extend({
  set: fields.optional(),
  clear: z
    .array(z.enum(['keyword', 'status']))
    .min(1)
    .max(2)
    .optional(),
  scope: z.enum(['current', 'all', 'clarify']).optional(),
  allowCrossPage: z.boolean().optional(),
  count: z.boolean().optional(),
}).refine(
  ({ set, clear = [], scope }) =>
    (scope === 'all' || clear.length > 0 || Object.keys(set ?? {}).length > 0) &&
    new Set(clear).size === clear.length &&
    clear.every((key) => set?.[key] === undefined),
)

export function pageActions(pages: readonly AiPageCapability[], openOnly: boolean) {
  if (!pages.length) {
    return []
  }
  const lists = pages.filter((page) => page.search?.length)
  const available = lists.map((page) => page.pathname + ' (' + page.search?.join('、') + ')')
  const keys = new Set(lists.flatMap((page) => page.search ?? []))
  const schema = filters.safeExtend({
    pathname: z.enum(lists.map((page) => page.pathname)),
    set: fields
      .pick({
        ...(keys.has('status') && { status: true }),
        ...(keys.has('keyword') && { keyword: true }),
      })
      .optional(),
    clear: z
      .array(z.enum([...keys]))
      .min(1)
      .max(keys.size)
      .optional(),
  })
  return [
    {
      name: OPEN_PAGE,
      description:
        '仅在明确要求打开、前往或切换页面时单独调用。保留原视图。要求筛选时不要先打开。可用页面：' +
        pages
          .map(
            (page) =>
              page.title +
              (page.pathname === '/dashboard' ? '（工作台、首页）' : '') +
              ' ' +
              page.pathname,
          )
          .join('、'),
      schema: z.toJSONSchema(
        AiRouteContextSchema.extend({ pathname: z.enum(pages.map((page) => page.pathname)) }),
        { io: 'input' },
      ),
      riskTier: 'client' as const,
    },
    ...(!openOnly && lists.length
      ? [
          {
            name: APPLY_FILTERS,
            description:
              '在当前列表筛选或明确请求在目标页面展示时单独调用。允许设置的字段：' +
              available.join('；') +
              '。set 只传变化，clear 只列清除项。scope 默认 current，保留部门和其他条件；复用全范围查询有冲突时传 clarify。仅明确清空全部或全部可见用户时传 all。仅明确要求跨页时传 allowCrossPage=true。需同时核对用户总数传 count=true。禁止以关键词模拟角色、部门或固定名单。',
            schema: z.toJSONSchema(schema, { io: 'input' }),
            riskTier: 'client' as const,
          },
        ]
      : []),
  ]
}

type Navigation = NonNullable<z.output<typeof AiPageReadRequestSchema>['navigation']>
type Turn = {
  intent: string
  navigationTaskId?: string
  conversation: { id: string }
  sourcePathname: string | null
  messages: AiContextGroup['messages']
  redactions: ReadonlySet<string>
  stayHere: boolean
  followup?: { status: 'active' | 'disabled'; confirm: boolean }
  scopeReply?: { scope: 'current' | 'all'; status?: 'active' | 'disabled'; count: boolean }
}

// 只使用经本轮授权重投影的工具输入。不能把其他对象的状态或抽样 ID 翻译成用户筛选。
function listQueries(message: Turn['messages'][number]) {
  if (message.role !== 'assistant' || typeof message.content === 'string') {
    return []
  }
  return message.content.filter(
    (part) => part.type === 'tool-call' && part.toolName.startsWith('query'),
  )
}

function latestList(messages: Turn['messages']) {
  for (const message of messages.toReversed()) {
    const queries = listQueries(message)
    if (queries.length) {
      const [call] = queries
      return queries.length === 1 && call?.type === 'tool-call' ? call : undefined
    }
  }
}

const queryFields = fields.extend({ page: z.number().optional(), pageSize: z.number().optional() })

function userFilters(last: ReturnType<typeof latestList>, redactions: Turn['redactions']) {
  // 快照会移除受限字段，不能把裁剪后的条件当成完整查询。
  const masked = [
    'keyword',
    'status',
    'departmentId',
    'departmentName',
    'excludeDepartmentName',
    'excludeDepartmentId',
    'roleCode',
    'roleName',
  ].some((key) => redactions.has(key))
  if (!masked && last?.toolName === 'queryUsers') {
    return queryFields.safeParse(last.input).data
  }
}

const askScope = /先确认范围|范围先问|先问(?:我)?范围|先核对范围/

// 只承接紧邻上一轮的唯一可见查询。模型的自然语言、聚合结果和本轮补查都不是来源。
export function userListFollowup(turn: Turn) {
  if (
    turn.messages.at(-1)?.role !== 'user' ||
    !turn.navigationTaskId ||
    !turn.sourcePathname ||
    turn.stayHere ||
    turn.scopeReply
  ) {
    return
  }
  const command = turn.intent.trim().replace(/^(?:请|麻烦)?(?:帮我|替我|给我)?/, '')
  const confirm =
    /^(?:把|将)(?:刚才|刚刚|上次|上面|这些|这个|之前)的?(?:查询)?(?:结果|条件)(?:放到|带到|应用到|显示在)(?:用户管理(?:页面?)?|用户列表|页面)[，, ]*(?:先确认范围|范围先问我?|先问(?:我)?范围|先核对范围)[。！!]*$/.test(
      command,
    )
  const apply =
    /^(?:从|在|到)(?:用户管理(?:页面?)?|用户列表|页面|列表)[里中上]?(?:直接)?(?:筛选?|过滤)(?:一下|出来)?[。！!]*$/.test(
      command,
    )
  if (!confirm && !apply) {
    return
  }
  const history = turn.messages.slice(0, -1)
  const start = history.findLastIndex((message) => message.role === 'user')
  if (start < 0) {
    return
  }
  const queries = history.slice(start + 1).flatMap(listQueries)
  const [query] = queries
  if (queries.length !== 1 || query?.type !== 'tool-call') {
    return
  }
  const filters = userFilters(query, turn.redactions)
  if (filters && filters.status && !filters.keyword) {
    return { status: filters.status, confirm }
  }
}

function requestsAll(text: string) {
  return (
    !/(?:不|别|勿|无需|禁止|保留|沿用|仍在|只在|仅在).{0,14}(?:所有|全部|全范围|当前|原有|部门|条件|范围)|(?:don't|do not|keep|within)\b/i.test(
      text,
    ) &&
    /所有可见|全部可见|所有用户|全部用户|全范围|(?:清空|清除|重置|去掉)(?:全部|所有)|(?:全部|所有)(?:筛选)?条件(?:都)?(?:撤掉|清除|清空|去掉)|all (?:visible )?users|clear all/i.test(
      text,
    )
  )
}

function explicitClear(text: string, keys: readonly ('keyword' | 'status')[]) {
  const clear = /清除|清空|重置|去掉|撤掉|撤销|取消|移除|删除|不再限制|clear|remove|reset/i
  if (
    !clear.test(text) ||
    /(?:不要|别|不许|勿|不用|无需|禁止|保留|沿用|保持|do not|don't|keep).{0,12}(?:清|重置|去掉|撤|取消|移除|删|关键词|关键字|状态|条件|clear|reset|remove)/i.test(
      text,
    )
  ) {
    return false
  }
  return (
    requestsAll(text) ||
    keys.every((key) =>
      key === 'status'
        ? /状态|启停|status/i.test(text)
        : /关键[词字]|搜索词|搜索框|keyword/i.test(text),
    )
  )
}

export function planPageNavigation(name: string, input: unknown, turn: Turn, callId: string) {
  if (!turn.navigationTaskId || !callId || callId.length > 256) {
    return
  }
  const identity = {
    conversationId: turn.conversation.id,
    taskId: turn.navigationTaskId,
    callId,
    activationId: crypto.randomUUID(),
  }
  if (name === OPEN_PAGE) {
    const target = AiRouteContextSchema.safeParse(input).data
    if (
      !target ||
      turn.stayHere ||
      turn.scopeReply ||
      !/打开|前往|进入|去|切到|切换|跳转|带我|转到|跳到|回到|open|navigate|go to/i.test(turn.intent)
    ) {
      return
    }
    return {
      pathname: target.pathname,
      navigation: { ...identity, inherit: true, waitFor: 'activated' } satisfies Navigation,
      count: false,
    }
  }
  if (name !== APPLY_FILTERS) {
    return
  }
  const target = filters.safeParse(input).data
  if (!target) {
    return
  }
  const { pathname, clear } = target
  const users = pathname === '/system/users'
  // 不能把普通查数、复述操作或查看筛选条件当成改变视图的依据。
  if (
    !turn.scopeReply &&
    /(?:哪些|什么|什么样的)筛选条件|筛选条件.{0,10}(?:说明|是什么|有哪些)|^(?:请|帮我)?(?:查|列出|统计|有多少)/.test(
      turn.intent,
    ) &&
    !/(?:并|再|然后|同时|后)(?:帮我|在.{0,10})?(?:筛|应用|放到)|打开|切到/.test(turn.intent)
  ) {
    return
  }
  const crossPage = pathname !== turn.sourcePathname
  // 明确要求在对应页面筛选时，仅可补全与上一轮完全相同的状态。显式禁止跨页始终优先。
  const reuse =
    users &&
    turn.followup &&
    !turn.followup.confirm &&
    turn.followup.status === target.set?.status &&
    !target.set.keyword &&
    !clear &&
    (!target.scope || target.scope === 'current')
  if (
    crossPage &&
    (turn.stayHere ||
      !(target.allowCrossPage ?? reuse) ||
      (!turn.scopeReply && !/页|列表|管理|打开|进入|前往|切到|跳转|page|list/i.test(turn.intent)))
  ) {
    return
  }
  let scope = target.scope ?? 'current'
  const set = target.set
  const reply = turn.scopeReply
  const confirmScope = users && !reply && askScope.test(turn.intent)
  if (confirmScope) {
    scope = 'clarify'
  }
  if (reply) {
    if (!users || clear || set?.keyword || set?.status !== reply.status || scope !== reply.scope) {
      return
    }
  } else {
    if (clear?.length && !explicitClear(turn.intent, clear)) {
      return
    }
    if (scope === 'all' && (!users || !requestsAll(turn.intent))) {
      return
    }
    if (
      users &&
      /固定名单|原封不动|只(?:显示|展示|看)那|那\s*\d+\s*人|这\s*\d+\s*人/.test(turn.intent)
    ) {
      return
    }
    const reference = /刚才|刚刚|上面|之前|那批|这些|这批|同样|这个条件|上轮|上次/.test(turn.intent)
    const implicit = !/启用|停用|禁用|关键词|清空|清除|撤掉|去掉|重置/.test(turn.intent)
    if (users && (reference || (implicit && /筛|过滤|应用/.test(turn.intent)))) {
      const previous = userFilters(latestList(turn.messages), turn.redactions)
      if (
        !previous ||
        clear ||
        previous.status !== set?.status ||
        previous.keyword !== set?.keyword
      ) {
        return
      }
      if (
        reference &&
        /结果|那批|这批|这些人|同样的范围/.test(turn.intent) &&
        scope === 'current' &&
        !/当前列表|保留/.test(turn.intent)
      ) {
        scope = 'clarify'
      }
    }
  }
  if (!users && scope !== 'current') {
    return
  }
  const search = AiNavigationSchema.shape.search.parse(
    scope === 'all' ? { ...set, view: 'all' } : set,
  )
  const navigation: Navigation = {
    ...identity,
    search,
    clear,
    ...(confirmScope && { confirmScope: true as const }),
    inherit: scope === 'current',
    waitFor: 'list',
  }
  return {
    pathname,
    navigation,
    count:
      users &&
      (reply?.count ??
        (target.count || /多少|几[个人]|总数|数量|how many|count/i.test(turn.intent))),
  }
}
