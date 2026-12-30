import { z } from 'zod'

import type { AiContextGroup } from '#features/ai/logic'
import type { AiPageCapability } from '#shared/ai/capabilities'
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
  source: z.enum(['direct', 'previous', 'pending']).optional(),
  set: fields.optional(),
  clear: z
    .array(z.enum(['keyword', 'status']))
    .min(1)
    .max(2)
    .optional(),
  scope: z.enum(['current', 'all', 'clarify']).optional(),
  replaceView: z.boolean().optional(),
  allowCrossPage: z.boolean().optional(),
  count: z.boolean().optional(),
}).refine(
  ({ set, clear = [], scope }) =>
    (scope === 'all' || clear.length > 0 || Object.keys(set ?? {}).length > 0) &&
    new Set(clear).size === clear.length &&
    clear.every((key) => set?.[key] === undefined),
)

export function pageActions(pages: readonly AiPageCapability[]) {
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
    ...(lists.length
      ? [
          {
            name: APPLY_FILTERS,
            description:
              '在当前列表筛选或明确请求在目标页面展示时单独调用。允许设置的字段：' +
              available.join('；') +
              '。source 默认 direct；复用最近一次用户查询必须传 previous 和完全相同的筛选；回答待确认范围传 pending。set 只传变化，clear 只列清除项。scope 默认 current，保留部门和其他条件；复用全范围查询有冲突时传 clarify。仅明确清空全部或全部可见用户时传 all，直接替换范围还须传 replaceView=true。点名目标页时用 pathname 指定；限制在当前页时传 allowCrossPage=false。需同时核对用户总数传 count=true。禁止以关键词模拟角色、部门或固定名单。',
            schema: z.toJSONSchema(schema, { io: 'input' }),
            riskTier: 'client' as const,
          },
        ]
      : []),
  ]
}

type Navigation = NonNullable<z.output<typeof AiPageReadRequestSchema>['navigation']>
type Turn = {
  navigationTaskId?: string
  conversation: { id: string }
  sourcePathname: string | null
  messages: AiContextGroup['messages']
  redactions: ReadonlySet<string>
  pending?: { type: string; status?: 'active' | 'disabled'; count?: boolean }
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
    if (!target) {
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
  if (pathname !== turn.sourcePathname && target.allowCrossPage === false) {
    return
  }
  const { set, scope = 'current', source = 'direct' } = target
  if (!users && (scope !== 'current' || source !== 'direct' || target.count)) {
    return
  }
  if (
    scope === 'all' &&
    source === 'direct' &&
    !target.replaceView &&
    !(clear?.includes('keyword') && clear.includes('status'))
  ) {
    return
  }
  if (turn.pending?.type === 'scope' && source !== 'pending') {
    return
  }
  if (source === 'previous') {
    const previous = userFilters(latestList(turn.messages), turn.redactions)
    if (
      !previous ||
      clear ||
      scope === 'all' ||
      previous.status !== set?.status ||
      previous.keyword !== set?.keyword
    ) {
      return
    }
  }
  if (source === 'pending') {
    if (
      turn.pending?.type !== 'scope' ||
      scope === 'clarify' ||
      clear ||
      set?.keyword ||
      !set?.status ||
      set.status !== turn.pending.status
    ) {
      return
    }
  }
  const confirmScope = scope === 'clarify'
  if (confirmScope && (!set?.status || set.keyword || clear)) {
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
    count: users && Boolean(source === 'pending' ? turn.pending?.count : target.count),
  }
}
