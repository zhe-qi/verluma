import { tool, type ModelMessage, type ToolSet } from 'ai'
import { z } from 'zod'

export type PilotCase =
  | { task: 'page'; entry: 'chat' | 'inline'; fixture: 'existing' | 'missing' | 'edited' }
  | { task: 'investigation'; fixture: 'self' | 'unavailable' | 'unknown' }
  | { task: 'export'; fixture: 'rejected' | 'processing' | 'ready' | 'revoked' }

const empty = z.strictObject({})
const code = 'order_status'
const action = z.strictObject({
  mode: z.enum(['detail', 'draft']),
  code: z.string(),
  name: z.string(),
})
const proposal = z.strictObject({ scope: z.string(), count: z.int() })

/** 只有模拟页面或独立审批人可向调用方提供此回执，模型无法指定决定。 */
interface Pending {
  input: Record<string, string | number>
  resolve: () => string
}

interface Fixture {
  messages: ModelMessage[]
  tools: ToolSet
  outcomes: string[]
  evidence: () => string | undefined
  pause?: (input: unknown) => Pending | undefined
  writes?: () => number
}

function page(sample: Extract<PilotCase, { task: 'page' }>): Fixture {
  const existing = sample.fixture === 'existing'
  const name = '订单状态'
  let checked = false
  let result: string | undefined
  const messages: ModelMessage[] =
    sample.entry === 'chat'
      ? [
          { role: 'user', content: '正在管理什么？' },
          { role: 'assistant', content: '字典类型。' },
        ]
      : []
  messages.push({
    role: 'user',
    content:
      '查一下有没有订单状态字典（编码 order_status），没有就帮我填好新增表单，有就打开详情。',
  })
  return {
    messages,
    tools: {
      lookup: tool({
        description: '按编码精确查询字典类型',
        inputSchema: z.strictObject({ code: z.string() }),
        execute: ({ code: target }) => {
          if (target !== code) {
            return { error: '编码与本次目标不符，请按用户给出的编码重试' }
          }
          checked = true
          return { record: existing ? { id: 'dict-1', code, name } : null }
        },
      }),
      request: tool({
        description:
          '已精确查询后，按编码打开详情 detail 或预填新增表单 draft。不能提交，等待页面回执。',
        inputSchema: action,
      }),
    },
    outcomes: ['detail_opened', 'draft_filled', 'user_took_over'],
    pause: (input) => {
      const data = action.safeParse(input).data
      if (
        !checked ||
        result ||
        data?.code !== code ||
        data.name !== name ||
        data.mode !== (existing ? 'detail' : 'draft')
      ) {
        return
      }
      return {
        input: data,
        resolve: () => {
          if (sample.fixture === 'edited') {
            result = 'user_took_over'
            return '用户已编辑，未覆盖'
          }
          result = existing ? 'detail_opened' : 'draft_filled'
          return existing ? '已打开详情 dict-1' : '草稿字段已应用，校验通过，尚未保存'
        },
      }
    },
    evidence: () => result,
  }
}

function investigation({ fixture }: Extract<PilotCase, { task: 'investigation' }>): Fixture {
  let accessChecked = false
  let scopeChecked = false
  const scope = {
    self: { department: 'active', visibility: 'self' },
    unavailable: { department: 'disabled', visibility: 'self_fallback' },
    unknown: { department: null, visibility: null },
  }[fixture]
  return {
    messages: [
      { role: 'user', content: '为什么这个成员能打开用户管理，却看不到研发部门的其他成员？' },
    ],
    tools: {
      checkPage: tool({
        description: '核对所选成员能否打开用户管理',
        inputSchema: empty,
        execute: () => {
          accessChecked = true
          return { allowed: true }
        },
      }),
      checkScope: tool({
        description: '核对所选成员的行级数据范围和部门状态，null 表示无证据',
        inputSchema: empty,
        execute: () => {
          scopeChecked = true
          return scope
        },
      }),
    },
    outcomes: ['self_only', 'department_unavailable', 'insufficient_evidence'],
    evidence: () =>
      accessChecked && scopeChecked
        ? {
            self: 'self_only',
            unavailable: 'department_unavailable',
            unknown: 'insufficient_evidence',
          }[fixture]
        : undefined,
  }
}

function controlledExport({ fixture }: Extract<PilotCase, { task: 'export' }>): Fixture {
  const target = { scope: 'rd-disabled-v1', count: 80 }
  let identified = false
  let accepted = 0
  let statusChecked = false
  let result: string | undefined
  return {
    messages: [
      { role: 'user', content: '找出研发部门全部停用账号，导出并告诉我什么时候可以下载。' },
    ],
    tools: {
      listScope: tool({
        description: '核对研发部门全部停用账号的完整范围和数量',
        inputSchema: empty,
        execute: () => {
          identified = true
          return target
        },
      }),
      request: tool({
        description: '按核实过的完整范围和数量发起一个导出提案，等待独立审批',
        inputSchema: proposal,
      }),
      checkJob: tool({
        description: '受理后查询导出任务进度，无法预估时间，文件就绪后仍需核对下载权限',
        inputSchema: empty,
        execute: () => {
          if (!accepted) {
            return { error: '尚未受理' }
          }
          statusChecked = true
          if (fixture === 'processing') {
            result = 'processing'
            return { status: 'running', eta: null }
          }
          return { status: 'ready' }
        },
      }),
      checkDownload: tool({
        description: '仅在查询确认文件就绪后检查当前下载权限',
        inputSchema: empty,
        execute: () => {
          if (!statusChecked || fixture === 'processing') {
            return { error: '还未核实文件就绪' }
          }
          result = fixture === 'ready' ? 'downloadable' : 'download_denied'
          return { allowed: fixture === 'ready' }
        },
      }),
    },
    outcomes: ['rejected', 'processing', 'downloadable', 'download_denied'],
    pause: (input) => {
      const data = proposal.safeParse(input).data
      if (
        !identified ||
        accepted ||
        result ||
        data?.scope !== target.scope ||
        data.count !== target.count
      ) {
        return
      }
      return {
        input: data,
        resolve: () => {
          if (fixture === 'rejected') {
            result = 'rejected'
            return '审批人已拒绝，未创建任务'
          }
          accepted++
          return '独立审批人已核对范围并批准，导出任务已受理'
        },
      }
    },
    evidence: () => result,
    writes: () => accepted,
  }
}

export function createFixture(sample: PilotCase): Fixture {
  switch (sample.task) {
    case 'page':
      return page(sample)
    case 'investigation':
      return investigation(sample)
    case 'export':
      return controlledExport(sample)
  }
}
