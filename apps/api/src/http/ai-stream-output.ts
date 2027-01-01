import type { UIMessage, UIMessageChunk, UIMessageStreamWriter } from 'ai'

import { editLayout, readLayout, listComponents } from '#features/ai/ai.logic'
import type { AiChatTurn } from '#features/ai/service'
import {
  AI_PAGE_READ_TOOL,
  AiToolExecutionOutputSchema,
  type AiToolExecutionOutput,
} from '@verluma/contract'

import { OPEN_PAGE, APPLY_FILTERS } from './ai-page-action.ts'

// 完成声明可能横跨 Markdown、逐字分片或多个文本块。只在完整句子上豁免明确的提问和能力说明。
const noReceipt = '未收到可核实的操作回执，无法确认操作结果。'
function normalizeClaim(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/[*_`~\\\p{Cf}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

function actionClaim(sentence: string) {
  const normalized = normalizeClaim(sentence)
  const compact = normalized.replace(/\s/gu, '')
  if (
    /^(?:请问)?已发布的公告有哪些[?。]?$/u.test(compact) ||
    /^(?:你说的|请解释)?[‘“「"']已(?:导出|发布|保存|提交)[’”」"'](?:是什么意思|什么意思|的含义)[?。]?$/u.test(
      compact,
    )
  ) {
    return false
  }
  const assertion = compact.replace(/^(?:我|助手)?(?:可以|能|可)(?:帮你|替你|为你)/u, '')
  return (
    /(?:已(?:经)?|成功|帮你|替你|为你).*(?:筛(?:选|好|出)|过滤|应用(?:了)?(?:条件|筛选)|打开|切换到|跳转|勾选|选中|预填|填入|提交|执行|创建|发布|写入|保存|停用|禁用|导出|修改|变更|更新|新增|添加|删除|审批|批准)/u.test(
      assertion,
    ) ||
    /(?:审批|审核|复核|申请)(?:已|已经)?(?:通过|批准|同意|驳回)|(?:筛选|过滤|预填|保存|创建|发布|执行|提交|页面切换|导出|修改|更新|新增|添加|删除|审批|停用|禁用)(?:任务|操作)?(?:已|已经|处理)?(?:成功|完成|生效|完毕|完了)|(?:文件|报表)(?:已(?:经)?生成|可下载)|(?:公告|通知)(?:当前|现)?(?:为|处于|是)(?:发布|已发布|已撤回|草稿)/u.test(
      assertion,
    ) ||
    /(?:我|我们|系统)(?:刚刚?|刚才)?(?:提交|保存|创建|导出|发布|批准|删除|修改)(?:了|完)/u.test(
      assertion,
    ) ||
    /\b(?:(?:I|we)(?:['’]ve| have)?|successfully|was|were|has been|have been|is now|is)\s+(?:(?:already|just|successfully)\s+)?(?:applied|opened|filtered|selected|saved|submitted|exported|approved|modified|published|created|updated|deleted|disabled)\b|\b(?:export|submission|approval|request)\s+(?:succeeded|completed|approved|granted|successful)\b/iu.test(
      normalized,
    )
  )
}

export function checkedProse(text: string) {
  const segments = text.split(/(?<=[。！？!?])|(?<=\.)(?=\s+[A-Z])/u)
  let previousBlocked = false
  return segments
    .map((segment) => {
      const blocked = actionClaim(segment)
      const result = blocked ? (previousBlocked ? '' : noReceipt) : segment
      previousBlocked = blocked
      return result
    })
    .join('')
}

// 同一轮的前端输出和持久化正文共用已核实的内容。
export function createTurnOutput(
  writer: UIMessageStreamWriter<UIMessage>,
  turn: Pick<AiChatTurn, 'definitions' | 'navigationTaskId'>,
  hasVerifiedAnswer: boolean,
  needsReceipt = false,
) {
  const serverCalls = new Map<string, string>()
  const announcedInputs = new Set<string>()
  const browserCalls = new Set<string>()
  function sendToolOutput(name: string, toolCallId: string, output: AiToolExecutionOutput) {
    const input =
      output.kind === 'card' && output.card.visibility === 'current' ? output.card.args : {}
    if (!announcedInputs.has(toolCallId)) {
      writer.write({
        type: 'tool-input-available',
        toolCallId,
        toolName: name,
        input,
        dynamic: true,
      })
    }
    writer.write({ type: 'tool-output-available', toolCallId, output, dynamic: true })
    if (output.kind === 'recoverable_error') {
      writer.write({
        type: 'data-tool-error',
        data: { toolName: name, ...output.error },
        transient: true,
      })
    }
  }
  const parts = new Map<string, { type: 'text' | 'reasoning'; text: string }>()

  function sendText(id: string, text: string) {
    parts.set(id, { type: 'text', text })
    writer.write({ type: 'text-start', id })
    writer.write({ type: 'text-delta', id, delta: text })
    writer.write({ type: 'text-end', id })
  }

  function handoff(text: string) {
    sendText('page-handoff', text)
  }
  // 供应商可能先发正文或推理，再发核验工具调用。工具状态仍实时发送，结论须等整轮定案。
  const deferProse = Boolean(turn.navigationTaskId) || hasVerifiedAnswer || needsReceipt
  const deferred: Array<{ type: 'text' | 'reasoning'; id: string; text: string }> = []

  function forward(chunk: Exclude<UIMessageChunk, { type: 'error' | 'abort' }>) {
    switch (chunk.type) {
      case 'text-delta':
      case 'reasoning-delta': {
        const type = chunk.type === 'text-delta' ? 'text' : 'reasoning'
        if (
          deferProse ||
          deferred.length ||
          /[可你请能我系已成帮替为筛过预保提页导修更新添删审复批创发执文报公通申a-z]|[停禁](?:用|$)/iu.test(
            chunk.delta.normalize('NFKC'),
          )
        ) {
          const last = deferred.at(-1)
          if (last?.id === chunk.id && last.type === type) {
            last.text += chunk.delta
          } else {
            deferred.push({ type, id: chunk.id, text: chunk.delta })
          }
          break
        }
        const key = `${type}:${chunk.id}`
        const part = parts.get(key) ?? { type, text: '' }
        part.text += chunk.delta
        parts.set(key, part)
        writer.write({ type: chunk.type, id: chunk.id, delta: chunk.delta })
        break
      }
      case 'text-start':
      case 'text-end':
      case 'reasoning-start':
      case 'reasoning-end':
        if (!deferProse) {
          writer.write(chunk)
        }
        break
      case 'tool-input-start':
      case 'tool-input-available':
      case 'tool-input-error':
        if (
          chunk.toolName === listComponents ||
          chunk.toolName === readLayout ||
          chunk.toolName === editLayout ||
          chunk.toolName === AI_PAGE_READ_TOOL ||
          chunk.toolName === OPEN_PAGE ||
          chunk.toolName === APPLY_FILTERS ||
          chunk.toolName === 'navigateToPage'
        ) {
          browserCalls.add(chunk.toolCallId)
        } else {
          serverCalls.set(chunk.toolCallId, chunk.toolName)
          // 保留读工具的运行态，服务端验证和脱敏前不展示模型给出的原始参数。
          if (
            turn.definitions.some((def) => def.name === chunk.toolName && def.riskTier === 'read')
          ) {
            const meta = {
              toolCallId: chunk.toolCallId,
              toolName: chunk.toolName,
              dynamic: true,
            }
            if (chunk.type === 'tool-input-start') {
              writer.write({ type: 'tool-input-start', ...meta })
            } else if (chunk.type === 'tool-input-available') {
              announcedInputs.add(chunk.toolCallId)
              writer.write({ type: 'tool-input-available', ...meta, input: {} })
            }
          }
        }
        break
      case 'tool-input-delta':
        if (!serverCalls.has(chunk.toolCallId) && !browserCalls.has(chunk.toolCallId)) {
          writer.write(chunk)
        }
        break
      case 'tool-output-available': {
        if (browserCalls.has(chunk.toolCallId) || chunk.output === null) {
          break
        }
        const name = serverCalls.get(chunk.toolCallId)
        if (!name) {
          break
        }
        const output = AiToolExecutionOutputSchema.parse(chunk.output)
        sendToolOutput(name, chunk.toolCallId, output)
        break
      }
      case 'tool-output-error':
        // SDK 在无法解析 JSON 时不会调用工具，绝不透传其原始验证文本。
        writer.write({
          type: 'tool-output-error',
          toolCallId: chunk.toolCallId,
          errorText: '工具参数无效',
        })
        break
      default:
        writer.write(chunk)
    }
  }

  function flush(truncated: boolean, receiptAnswer?: string) {
    const prose = deferred
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
    const checked = checkedProse(prose)
    if (receiptAnswer) {
      handoff(receiptAnswer)
    } else if (truncated) {
      handoff('页面只提供了部分选中项，无法根据样本核实全部所选账号的状态。')
    } else if (needsReceipt) {
      handoff(noReceipt)
    } else if (checked !== prose) {
      sendText('checked-answer', checked)
    } else {
      // 推理单独复核。跨块的操作断言不可作为可展开的推理或历史内容。
      const reasoning = deferred
        .filter((part) => part.type === 'reasoning')
        .map((part) => part.text)
        .join('')
      const safeReasoning = checkedProse(reasoning) === reasoning
      for (const [index, { type, text }] of deferred.entries()) {
        if (type === 'reasoning' && !safeReasoning) {
          continue
        }
        const id = 'checked-' + index
        parts.set(type + ':' + id, { type, text })
        writer.write({ type: type === 'text' ? 'text-start' : 'reasoning-start', id })
        writer.write({
          type: type === 'text' ? 'text-delta' : 'reasoning-delta',
          id,
          delta: text,
        })
        writer.write({ type: type === 'text' ? 'text-end' : 'reasoning-end', id })
      }
    }
  }

  return {
    sendToolOutput,
    sendText,
    handoff,
    forward,
    flush,
    content: () => [...parts.values()],
  }
}
