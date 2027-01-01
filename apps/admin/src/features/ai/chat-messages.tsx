import { DocumentAnswer, documentLocators } from '@/app/modules/context-engine.gen'
import { Confirmation } from '@/components/ai-elements/confirmation'
import { Message, MessageText } from '@/components/ai-elements/message'
import { Reasoning } from '@/components/ai-elements/reasoning'
import { HiddenHistory, Tool } from '@/components/ai-elements/tool'
import type { AiToolTarget } from '@/components/ai-elements/tool-result-cards'
import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { getToolOrDynamicToolName, isToolUIPart } from 'ai/ui'
import type { z } from 'zod'

import {
  AiToolExecutionOutputSchema,
  WorkbenchReceiptSchema,
  type AiMessageSchema,
  type AiToolCard,
  type AiToolExecutionOutput,
} from '@verluma/contract'

import {
  applyExecutionReceipt,
  type ApprovalCard,
  type ApprovalTrigger,
  type ExecutionReceipt,
} from './approval'
import type { AiUiMessage } from './chat-transport'
import { WorkbenchReceiptCard } from './workbench-turn'

type HistoryMessage = z.infer<typeof AiMessageSchema>
export interface ApprovalControls {
  readonly receipts: ReadonlyMap<string, ExecutionReceipt>
  readonly submittingId: string | null
  readonly disabled: boolean
  readonly onDecision: (card: ApprovalCard, trigger: ApprovalTrigger) => void
}

function getLiveToolOutput(part: AiUiMessage['parts'][number]): AiToolExecutionOutput | undefined {
  if (!isToolUIPart(part) || part.state !== 'output-available') {
    return undefined
  }
  return AiToolExecutionOutputSchema.safeParse(part.output).data
}

export function getLiveToolCard(part: AiUiMessage['parts'][number]) {
  const output = getLiveToolOutput(part)
  return output?.kind === 'card' ? output.card : undefined
}

// 诊断结果只供当前窗口阅读。只取流中的正文，不缓存工具参数、返回值或推理。
export function getTurnDiagnosis(message: AiUiMessage) {
  const cards = message.parts.map(getLiveToolCard).filter((card) => card !== undefined)
  const documents = cards.flatMap((card) => {
    if (
      card.visibility !== 'current' ||
      (card.toolName !== 'queryDocuments' && card.toolName !== 'browseDocuments') ||
      card.executionStatus !== 'succeeded'
    ) {
      return []
    }
    const result = documentLocators(card.result)
    return result ? [{ ...card, args: null, result }] : []
  })
  if (message.role !== 'assistant') {
    return null
  }
  const permissions = new Set<string>(['ai:use'])
  const otherIds: string[] = []
  let hiddenCount = 0
  for (const card of cards) {
    if (card.visibility !== 'current') {
      return null
    }
    switch (card.toolName) {
      case 'browseDocuments':
      case 'queryDocuments':
        if (!documents.some((item) => item.executionId === card.executionId)) {
          return null
        }
        break
      case 'diagnoseUserAccess':
      case 'diagnoseMenuAccess':
        permissions.add('user:read')
        permissions.add('role:read')
        if (card.toolName === 'diagnoseUserAccess') {
          permissions.add('user:write')
        }
        break
      case 'getExportStatus':
        permissions.add('export:read')
        break
      default:
        otherIds.push(card.executionId)
        continue
    }
    if (card.executionStatus !== 'succeeded') {
      return null
    }
    hiddenCount++
  }
  if (!hiddenCount) {
    return null
  }
  return {
    id: message.id,
    parts: message.parts.filter((p) => p.type === 'text').slice(-1),
    documents,
    hiddenCount,
    otherIds,
    permissions: [...permissions],
  }
}

export function withTurnDiagnosis(
  message: HistoryMessage,
  diagnosis: ReturnType<typeof getTurnDiagnosis>,
): HistoryMessage {
  if (
    !diagnosis ||
    message.id !== diagnosis.id ||
    message.role !== 'assistant' ||
    (message.content.visibility !== 'hidden' && !message.currentOnly)
  ) {
    return message
  }
  // 同轮其他数据仍须通过服务端回放核验，不能用本轮诊断绕过其他工具的隐藏判定。
  const visible = message.toolCards.filter((card) => card.visibility === 'current')
  if (
    message.toolCards.length - visible.length !== diagnosis.hiddenCount ||
    visible.length !== diagnosis.otherIds.length ||
    !diagnosis.otherIds.every((id) => visible.some((card) => card.executionId === id))
  ) {
    return message
  }
  return {
    ...message,
    content: { visibility: 'visible', parts: diagnosis.parts },
    currentOnly: undefined,
    toolCards: [...visible, ...diagnosis.documents],
  }
}

export function ReadToolCard({
  card,
  openPage,
  approval,
}: {
  readonly card: AiToolCard
  readonly openPage: (target: AiToolTarget) => void
  readonly approval: ApprovalControls
}) {
  if (card.visibility === 'hidden') {
    return <HiddenHistory />
  }
  if (card.toolName === 'queryDocuments' || card.toolName === 'browseDocuments') {
    return <DocumentAnswer result={card.result} />
  }
  if (card.toolName === 'editWorkbench') {
    const receipt = WorkbenchReceiptSchema.safeParse(card.result).data
    return receipt && card.executionStatus === 'succeeded' ? (
      <WorkbenchReceiptCard receipt={receipt} openPage={openPage} />
    ) : (
      <p role="status">{m.ai_workbench_failed()}</p>
    )
  }
  if (card.riskTier === 'write') {
    const current = applyExecutionReceipt(card, approval.receipts.get(card.executionId))
    return (
      <Confirmation
        card={current}
        disabled={approval.disabled}
        submitting={approval.submittingId === card.executionId}
        onDecision={(trigger) => approval.onDecision(current, trigger)}
      />
    )
  }
  return <Tool name={card.toolName} state={card.executionStatus} card={card} onOpen={openPage} />
}

export function HistoryChatMessage({
  message,
  openPage,
  approval,
  onBrowse,
}: {
  readonly message: HistoryMessage
  readonly openPage: (target: AiToolTarget) => void
  readonly approval: ApprovalControls
  readonly onBrowse?: () => void
}) {
  const parts = message.content.visibility === 'visible' ? message.content.parts : []
  const firstReasoning = parts.findIndex((part) => part.type === 'reasoning')
  const reasoning = parts.filter((part) => part.type === 'reasoning')
  const visible = message.toolCards.filter((card) => card.visibility === 'current')
  const hidden =
    message.content.visibility === 'hidden' || visible.length < message.toolCards.length
  return (
    <Message role={message.role}>
      {parts.map((part, index) => {
        if (part.type === 'reasoning') {
          return index === firstReasoning ? (
            <Reasoning key={index} text={reasoning.map(({ text }) => text).join('\n\n')} />
          ) : null
        }
        return <MessageText key={index} markdown={message.role === 'assistant'} text={part.text} />
      })}
      {hidden &&
        (message.currentOnly ? (
          <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
            <span>{m.ai_turn_only()}</span>
            {message.currentOnly === 'catalog' && onBrowse && (
              <Button size="sm" variant="outline" disabled={approval.disabled} onClick={onBrowse}>
                {m.ai_browse_again()}
              </Button>
            )}
          </div>
        ) : (
          <HiddenHistory />
        ))}
      {visible.map((card) => (
        <ReadToolCard key={card.executionId} card={card} openPage={openPage} approval={approval} />
      ))}
    </Message>
  )
}

export function LiveChatMessage({
  message,
  openPage,
  approval,
}: {
  readonly message: AiUiMessage
  readonly openPage: (target: AiToolTarget) => void
  readonly approval: ApprovalControls
}) {
  const firstReasoning = message.parts.findIndex((part) => part.type === 'reasoning')
  const reasoning = message.parts.filter((part) => part.type === 'reasoning')
  return (
    <Message role={message.role}>
      {message.parts.map((part, index) => {
        if (part.type === 'text') {
          return (
            <MessageText
              key={index}
              markdown={message.role === 'assistant'}
              streaming={part.state === 'streaming'}
              text={part.text}
            />
          )
        }
        if (part.type === 'reasoning') {
          return index === firstReasoning ? (
            <Reasoning
              key={index}
              text={reasoning.map(({ text }) => text).join('\n\n')}
              streaming={reasoning.some(({ state }) => state === 'streaming')}
            />
          ) : null
        }
        if (!isToolUIPart(part)) {
          return null
        }
        const name = getToolOrDynamicToolName(part)
        // 编辑工具可以在本轮内多次更新草稿，只有提交回执才代表保存成功。
        if (name === 'editWorkbench') {
          return null
        }
        const output = getLiveToolOutput(part)
        if (output?.kind === 'card') {
          // 资料只能在本轮内复用。等待消息落库且本轮权限复核后由历史消息展示，
          // 避免用户刚点击引用，流式消息就卸载并中断弹窗的复读请求。
          if (
            output.card.visibility === 'current' &&
            (output.card.toolName === 'queryDocuments' ||
              output.card.toolName === 'browseDocuments')
          ) {
            return null
          }
          return (
            <ReadToolCard
              key={part.toolCallId}
              card={output.card}
              openPage={openPage}
              approval={approval}
            />
          )
        }
        if (output?.kind === 'recoverable_error') {
          return <Tool key={part.toolCallId} name={name} state="failed" failure={output.error} />
        }
        const state =
          part.state === 'output-error'
            ? 'failed'
            : part.state === 'output-denied'
              ? 'cancelled'
              : part.state === 'output-available'
                ? 'succeeded'
                : part.state === 'input-streaming'
                  ? 'pending'
                  : 'running'
        const note =
          part.state === 'output-error'
            ? part.errorText
            : name === 'navigateToPage' && state === 'succeeded'
              ? m.ai_tool_navigated()
              : undefined
        return <Tool key={part.toolCallId} name={name} state={state} note={note} />
      })}
    </Message>
  )
}
