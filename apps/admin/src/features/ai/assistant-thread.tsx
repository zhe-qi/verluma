import { Context } from '@/components/ai-elements/context'
import { Conversation } from '@/components/ai-elements/conversation'
import { ModelSelector, ReasoningEffortSelector } from '@/components/ai-elements/model-selector'
import { PromptInput } from '@/components/ai-elements/prompt-input'
import { Suggestions } from '@/components/ai-elements/suggestion'
import { getToolLabel, type AiToolTarget } from '@/components/ai-elements/tool-result-cards'
import { evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { MessageScrollerItem } from '@/components/ui/message-scroller'
import { SheetHeader } from '@/components/ui/sheet'
import { orpc } from '@/lib/orpc'
import { normalizeTabKey } from '@/lib/route-tabs'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore, type AiTableTarget } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useChat } from '@ai-sdk/react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { Pin, PinOff, Plus, Sparkles, X } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { AiPageReadRequestSchema } from '@verluma/contract'

import {
  canDecideApproval,
  executionReceiptSchema,
  getApprovalPermission,
  invalidateSuccessfulExecution,
  useApprovalOutcomes,
  type ApprovalCard,
  type ApprovalTrigger,
  type ExecutionReceipt,
} from './approval'
import {
  getLiveToolCard,
  HistoryChatMessage,
  LiveChatMessage,
  ReadToolCard,
  type ApprovalControls,
} from './chat-messages'
import {
  AiChatError,
  createAiChatTransport,
  resolveAiModel,
  sendAiPageReadResponse,
  sessionSchema,
  type AiSession,
} from './chat-transport'
import { getAiCommands } from './commands'
import { ConversationHistory, useConversationList } from './conversation-history'
import { DrawerSurface } from './drawer-surface'
import { AdminAiPathnameSchema, navigateToAiPage, resolveAiNavigation } from './navigation'
import { readAiPageContext } from './page-context'

const continuationSchema = z.object({ message: z.string() })
// v2 的结构化错误由同一调用的工具输出渲染。旧版事件可能没有对应的工具输出。
const legacyToolErrorSchema = z.object({
  toolName: z.string(),
  message: z.string().max(300),
  retryable: z.undefined().optional(),
  error: z.undefined().optional(),
})
const continuationLabels: Record<string, () => string> = {
  '审批已提交，模型续写失败': m.ai_continuation_failed,
  '审批已提交，模型续写已中断': m.ai_continuation_stopped,
  '审批已提交，续写保存失败': m.ai_continuation_save_failed,
  '所选模型不可用，未续写回复': m.ai_continuation_unavailable,
  '此模型需要新建对话，未续写回复': m.ai_continuation_policy,
  '模型上下文预算不足，未续写回复': m.ai_continuation_budget,
}

interface ThreadProps {
  readonly threadKey: number
  readonly historyId: string | null | undefined
  readonly open: boolean
  readonly desktop: boolean
  readonly tableTarget: AiTableTarget | null
}

function canStartThread(key: number) {
  return useAiAssistantStore.getState().threadKey === key
}

function messageHistoryOptions(id: string) {
  return orpc.ai.listMessages.infiniteOptions({
    input: (cursor: string | undefined) => ({ id, limit: 30, cursor }),
    initialPageParam: undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  })
}

export function AssistantThread({ threadKey, historyId, open, desktop, tableTarget }: ThreadProps) {
  const user = useAuthStore((state) => state.auth.user)
  const pinned = useAiAssistantStore((state) => state.pinned)
  const activeId = useAiAssistantStore((state) => state.activeConversationId)
  const modelPreference = useAiAssistantStore((state) => state.selectedModelId)
  const selectedEffort = useAiAssistantStore((state) => state.selectedReasoningEffort)
  const pendingLaunch = useAiAssistantStore((state) => state.pendingLaunch)
  const pathname = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const submitting = useRef(false)
  const lastRequest = useRef<{ id: string; text: string; pathname: string } | null>(null)
  const decision = useRef<ApprovalCard | null>(null)
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [receipts, setReceipts] = useState<ReadonlyMap<string, ExecutionReceipt>>(() => new Map())
  const [continuation, setContinuation] = useState<string | null>(null)
  const [toolErrors, setToolErrors] = useState<z.infer<typeof legacyToolErrorSchema>[]>([])
  const [roundVisible, setRoundVisible] = useState(false)
  const [finishedAfter, setFinishedAfter] = useState<number | null>(null)
  const [wasOpen, setWasOpen] = useState(open)
  const [draft, setDraft] = useState('')
  const [session, setSession] = useState<AiSession | null>(null)
  const [renamedTitle, setRenamedTitle] = useState<string | null>(null)
  const [streamArchived, setStreamArchived] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [transport] = useState(() =>
    createAiChatTransport((id) => useAiAssistantStore.getState().acceptSession(threadKey, id)),
  )

  const latest = useConversationList(open && historyId === undefined)
  const models = useQuery({ ...orpc.ai.listModels.queryOptions(), enabled: open })
  const detail = useQuery({
    ...orpc.ai.getConversation.queryOptions({ input: { id: activeId ?? '' } }),
    enabled: open && Boolean(activeId),
    staleTime: 0,
  })
  const detailReady = open && detail.isSuccess && detail.fetchStatus === 'idle'
  const historyOptions = messageHistoryOptions(activeId ?? '')
  const history = useInfiniteQuery({
    ...historyOptions,
    enabled: Boolean(activeId) && detailReady,
    staleTime: 0,
  })
  // 已关抽屉或已切换会话的请求不能充当下一次打开的授权核验。
  useEffect(() => {
    if (open && activeId) {
      return () => {
        void queryClient.cancelQueries({
          queryKey: orpc.ai.getConversation.queryKey({ input: { id: activeId } }),
        })
        void queryClient.cancelQueries({
          queryKey: orpc.ai.listMessages.key({ input: { id: activeId } }),
        })
      }
    }
  }, [activeId, open, queryClient])

  async function openPage(target: unknown) {
    const current = useAuthStore.getState().auth.user
    const destination = resolveAiNavigation(current, target)
    if (!destination || !canStartThread(threadKey)) {
      return false
    }
    await navigateToAiPage(navigate, destination)
    if (!desktop && !tableTarget && canStartThread(threadKey)) {
      useAiAssistantStore.getState().setOpen(false)
    }
    return true
  }

  function openSource(target: AiToolTarget) {
    void openPage(target).then(
      (ok) => {
        if (!ok) {
          toast.error(m.ai_tool_navigation_denied())
        }
      },
      () => toast.error(m.ai_tool_navigation_denied()),
    )
  }

  const chat = useChat({
    transport,
    generateId: () => crypto.randomUUID(),
    onData: (part) => {
      if (!canStartThread(threadKey)) {
        return
      }
      if (part.type === 'data-session') {
        const parsed = sessionSchema.safeParse(part.data)
        if (parsed.success) {
          const store = useAiAssistantStore.getState()
          if (
            store.activeConversationId === null ||
            store.activeConversationId === parsed.data.conversationId
          ) {
            store.acceptSession(threadKey, parsed.data.conversationId)
            setSession(parsed.data)
          }
        }
      } else if (part.type === 'data-page-read') {
        const request = AiPageReadRequestSchema.safeParse(part.data).data
        const source = lastRequest.current
        if (request && source) {
          void sendAiPageReadResponse({
            trigger: 'provide-page-context',
            requestId: request.requestId,
            result: readAiPageContext(request, source.pathname),
          })
        }
      } else if (part.type === 'data-execution') {
        const receipt = executionReceiptSchema.safeParse(part.data).data
        const target = decision.current
        if (
          receipt &&
          target &&
          receipt.conversationId === target.conversationId &&
          receipt.executionId === target.executionId &&
          receipt.toolName === target.toolName
        ) {
          setReceipts((previous) => new Map(previous).set(receipt.executionId, receipt))
          invalidateSuccessfulExecution(queryClient, receipt)
        }
      } else if (part.type === 'data-continuation') {
        const data = continuationSchema.safeParse(part.data).data
        if (data) {
          setContinuation(
            Object.hasOwn(continuationLabels, data.message)
              ? continuationLabels[data.message]()
              : data.message,
          )
        }
      } else if (part.type === 'data-tool-error') {
        const error = legacyToolErrorSchema.safeParse(part.data).data
        if (error) {
          setToolErrors((previous) => [...previous, error])
        }
      }
    },
    onToolCall: async ({ toolCall }) => {
      if (toolCall.toolName !== 'navigateToPage') {
        return
      }
      const opened = await openPage(toolCall.input).catch(() => false)
      // SDK 在处理工具输入时持有消息队列，回填输出必须在回调退出后执行。
      void chat.addToolOutput(
        opened
          ? { tool: toolCall.toolName, toolCallId: toolCall.toolCallId, output: { opened } }
          : {
              tool: toolCall.toolName,
              toolCallId: toolCall.toolCallId,
              state: 'output-error',
              errorText: m.ai_tool_navigation_denied(),
            },
      )
    },
    onError: (error) => {
      if (!canStartThread(threadKey) || !(error instanceof AiChatError)) {
        return
      }
      const request = lastRequest.current
      if (request) {
        chat.setMessages((messages) => messages.filter(({ id }) => id !== request.id))
      }
      if (error.status === 409 && error.code === 'CONFLICT') {
        if (error.message === '此模型需要新建对话') {
          setConflict(true)
          return
        }
        if (/部门已变更|会话已归档/.test(error.message)) {
          setStreamArchived(true)
          void queryClient.invalidateQueries({ queryKey: orpc.ai.getConversation.key() })
          return
        }
      }
      if (request) {
        setDraft((value) => value || request.text)
      }
      if (error.status === 403) {
        void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      }
      if (error.status === 400) {
        void queryClient.invalidateQueries({ queryKey: orpc.ai.listModels.key() })
      }
    },
    onFinish: () => {
      const id = useAiAssistantStore.getState().activeConversationId
      if (!canStartThread(threadKey) || !id) {
        return
      }
      const messagesKey = orpc.ai.listMessages.key({ input: { id } })
      setFinishedAfter(
        queryClient.getQueryState(messageHistoryOptions(id).queryKey)?.dataUpdatedAt ?? 0,
      )
      // 生成结束前发出的取数请求可能只读到空占位，交接需要生成结束后的响应。
      void queryClient.cancelQueries({ queryKey: messagesKey })
      void queryClient.invalidateQueries({ queryKey: orpc.ai.listConversations.key() })
      void queryClient.invalidateQueries({
        queryKey: orpc.ai.getConversation.key({ input: { id } }),
      })
      void queryClient.invalidateQueries({ queryKey: messagesKey })
    },
  })

  useEffect(() => {
    if (!open || historyId !== undefined || !latest.isSuccess) {
      return
    }
    const candidate = latest.data.pages
      .flatMap((page) => page.items)
      .find(({ status }) => status === 'active')
    if (!candidate && latest.hasNextPage) {
      if (!latest.isFetching) {
        void latest.fetchNextPage()
      }
      return
    }
    useAiAssistantStore.getState().selectConversation(candidate?.id ?? null, { keepLaunch: true })
  }, [open, historyId, latest])

  const model = resolveAiModel(models.data ?? [], modelPreference, detail.data?.modelId)
  const archived =
    streamArchived || session?.status === 'archived' || detail.data?.status === 'archived'
  const busy = chat.status === 'submitted' || chat.status === 'streaming'
  if (open !== wasOpen) {
    setWasOpen(open)
    setRoundVisible(open && busy)
    if (!busy) {
      setReceipts(new Map())
      setContinuation(null)
      setToolErrors([])
    }
  }
  const detailError = detail.isError && detail.fetchStatus === 'idle'
  const historyError = detailReady && history.isError && history.fetchStatus === 'idle'
  const replayReady =
    detailReady && history.isSuccess && !history.isRefetching && history.fetchStatus !== 'paused'
  const loadingHistory = historyId === undefined || (Boolean(activeId) && !replayReady)
  const disabled = archived || conflict || loadingHistory || !model
  const title = detailReady
    ? (renamedTitle ?? detail.data.title)
    : (busy && session?.title) || m.ai_title()
  const persisted = finishedAfter !== null && history.dataUpdatedAt > finishedAfter
  const showRound = open && !detailError && !historyError && (busy || (roundVisible && !persisted))
  const { messages, setMessages } = chat
  useEffect(() => {
    if (!busy && !showRound && messages.length) {
      setMessages([])
    }
  }, [busy, showRound, messages.length, setMessages])
  const storedMessages = replayReady ? history.data.pages.flatMap((page) => page.items) : []
  const contextUsage = storedMessages
    .map(({ content }) => (content.visibility === 'visible' ? content.contextUsage : undefined))
    .find((usage) => usage?.modelId === model?.id)
  const hiddenIds = new Set(
    storedMessages.filter(({ content }) => content.visibility === 'hidden').map(({ id }) => id),
  )
  const liveMessages = showRound ? messages.filter(({ id }) => !hiddenIds.has(id)) : []
  // 助手消息会先写入空占位。同一 ID 的活跃流覆盖落库占位，最终再交回服务端快照。
  const liveIds = new Set(liveMessages.map(({ id }) => id))
  const historyMessages = storedMessages.filter(({ id }) => !liveIds.has(id)).toReversed()
  const pendingApprovals = replayReady ? detail.data.pendingApprovals : []
  const shownApprovals = new Set(
    [
      ...historyMessages.flatMap(({ toolCards }) => toolCards),
      ...liveMessages.flatMap(({ parts }) => parts.map(getLiveToolCard)),
    ].flatMap((card) => (card?.visibility === 'current' ? [card.executionId] : [])),
  )

  // 待审批单可能来自尚未加载的较早消息。详情刷新移除待审批单后保留已提交的状态。
  const pendingIds = new Set(
    pendingApprovals.flatMap((card) => (card.visibility === 'current' ? [card.executionId] : [])),
  )
  const recentDecisions = (showRound ? [...receipts.values()] : []).filter(
    ({ executionId }) => !shownApprovals.has(executionId) && !pendingIds.has(executionId),
  )
  useApprovalOutcomes(
    activeId,
    replayReady ? detail.data : undefined,
    replayReady ? history.data : undefined,
  )

  function startRound() {
    submitting.current = true
    chat.setMessages([])
    setReceipts(new Map())
    setContinuation(null)
    setToolErrors([])
    setFinishedAfter(null)
    setRoundVisible(true)
  }

  function submitDecision(card: ApprovalCard, trigger: ApprovalTrigger) {
    const id = useAiAssistantStore.getState().activeConversationId
    if (
      !id ||
      !canStartThread(threadKey) ||
      id !== card.conversationId ||
      busy ||
      submitting.current ||
      archived ||
      !replayReady ||
      receipts.has(card.executionId) ||
      !canDecideApproval(card, trigger, Date.now())
    ) {
      return
    }
    const permission = getApprovalPermission(card.toolName)
    if (
      trigger === 'approve-tool' &&
      (!permission ||
        !evaluateUserPermission(
          useAuthStore.getState().auth.user,
          ['ai:mutate', permission],
          'all',
        ))
    ) {
      return
    }
    startRound()
    decision.current = card
    setSubmittingId(card.executionId)
    chat.clearError()
    void chat
      .sendMessage(undefined, {
        body: {
          trigger,
          conversationId: id,
          executionId: card.executionId,
          modelId: model?.id,
          reasoningEffort: model?.supportsReasoningEffort ? selectedEffort : undefined,
        },
      })
      .finally(() => {
        submitting.current = false
        decision.current = null
        setSubmittingId(null)
      })
  }

  const approval: ApprovalControls = {
    receipts,
    submittingId,
    disabled: busy || archived || !replayReady,
    onDecision: submitDecision,
  }
  const commands = getAiCommands(user, pathname)
  const readCommands = commands.filter(({ mode }) => mode === 'submit')
  const suggestions = readCommands.map(({ label }) => label()).slice(0, 4)
  const followUps = readCommands
    .flatMap(({ followUp }) => (followUp ? [followUp()] : []))
    .slice(0, 3)
  const isEmpty = historyMessages.length === 0 && liveMessages.length === 0 && !loadingHistory

  function send(text: string) {
    const value = text.trim()
    if (!value || !model || disabled || busy || submitting.current) {
      return false
    }
    const store = useAiAssistantStore.getState()
    const id = crypto.randomUUID()
    const route = AdminAiPathnameSchema.safeParse(pathname)
    lastRequest.current = { id, text: value, pathname }
    startRound()
    setDraft('')
    void chat
      .sendMessage(
        { id, role: 'user', parts: [{ type: 'text', text: value }] },
        {
          body: {
            conversationId: store.activeConversationId ?? undefined,
            modelId: model.id,
            reasoningEffort: model.supportsReasoningEffort ? selectedEffort : undefined,
            routeContext: route.success ? { pathname: route.data } : undefined,
            browserPageRead: model.supportsTools ? true : undefined,
          },
        },
      )
      .finally(() => {
        submitting.current = false
        lastRequest.current = null
      })
    return true
  }

  function selectConversation(id: string | null) {
    if (!busy && (id === null || activeId !== id)) {
      useAiAssistantStore.getState().selectConversation(id)
    }
  }

  const launch = useEffectEvent(() => {
    const store = useAiAssistantStore.getState()
    const action = store.pendingLaunch
    if (!action) {
      return
    }
    if (action.mode === 'submit' && !disabled) {
      if (send(action.text)) {
        store.consumeLaunch()
      }
      return
    }
    setDraft(action.text)
    store.consumeLaunch()
    if (!disabled) {
      inputRef.current?.focus()
    }
  })

  useEffect(() => {
    if (open && pendingLaunch && !busy && !loadingHistory && !models.isPending) {
      // 等同一轮挂载稳定后再发请求，避免 StrictMode 首次清理中止刚启动的流。
      const frame = requestAnimationFrame(() => launch())
      return () => cancelAnimationFrame(frame)
    }
  }, [open, pendingLaunch, busy, loadingHistory, models.isPending])

  const initialLoadError =
    historyId === undefined
      ? latest.isError || latest.isFetchNextPageError
      : detailError || historyError
  const errorText =
    chat.error instanceof AiChatError
      ? chat.error.message || m.ai_chat_failed()
      : m.ai_chat_failed()
  const traceId = chat.error instanceof AiChatError ? chat.error.traceId : undefined
  const pinLabel = pinned ? m.ai_float() : m.ai_dock()

  return (
    <DrawerSurface desktop={desktop} open={open} tableTarget={tableTarget}>
      <SheetHeader
        data-ai-move-handle=""
        className="min-w-0 shrink-0 flex-row items-center gap-1 border-b px-3 py-2 group-data-[ai-mode=floating]/assistant:cursor-grab group-data-[ai-mode=floating]/assistant:touch-none group-data-[ai-mode=floating]/assistant:select-none"
      >
        <div className="min-w-0 flex-1">
          <ConversationHistory
            title={title}
            activeId={activeId}
            busy={busy}
            onSelect={selectConversation}
            onRename={(id, nextTitle) => {
              if (id === activeId) {
                setRenamedTitle(nextTitle)
              }
            }}
          />
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m.ai_new()}
          title={m.ai_new()}
          disabled={busy}
          onClick={() => selectConversation(null)}
        >
          <Plus />
        </Button>
        {desktop && !tableTarget && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={pinLabel}
            title={pinLabel}
            onClick={() => useAiAssistantStore.getState().setPinned(!pinned)}
          >
            {pinned ? <Pin /> : <PinOff />}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={m.common_close()}
          title={m.common_close()}
          onClick={() => {
            useAiAssistantStore.getState().setOpen(false)
            tableTarget?.trigger.focus()
          }}
        >
          <X />
        </Button>
      </SheetHeader>
      <Conversation
        hasEarlier={replayReady && history.hasNextPage}
        loadingEarlier={history.isFetchingNextPage}
        earlierError={history.isFetchNextPageError}
        loadEarlier={() => void history.fetchNextPage({ cancelRefetch: false })}
      >
        {initialLoadError ? (
          <Button
            variant="ghost"
            className="self-center"
            onClick={() => {
              if (historyId === undefined) {
                void (latest.isFetchNextPageError ? latest.fetchNextPage() : latest.refetch())
              } else if (detail.isError) {
                void detail.refetch()
              } else {
                void history.refetch()
              }
            }}
          >
            {m.ai_load_failed()}
          </Button>
        ) : (
          loadingHistory && (
            <p className="text-muted-foreground px-1 text-sm" role="status">
              {m.common_loading()}
            </p>
          )
        )}
        {isEmpty && (
          <Empty className="min-h-0 gap-3 p-2 md:p-4">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Sparkles aria-hidden />
              </EmptyMedia>
              <EmptyTitle role="heading" aria-level={2}>
                {m.ai_empty()}
              </EmptyTitle>
            </EmptyHeader>
            <div className="max-w-full">
              <Suggestions items={suggestions} onSelect={send} />
            </div>
          </Empty>
        )}
        {historyMessages.map((message) => (
          <MessageScrollerItem key={message.id} messageId={message.id}>
            <HistoryChatMessage message={message} openPage={openSource} approval={approval} />
          </MessageScrollerItem>
        ))}
        {liveMessages.map((message) => (
          <MessageScrollerItem
            key={message.id}
            messageId={message.id}
            scrollAnchor={message.role === 'user'}
          >
            <LiveChatMessage message={message} openPage={openSource} approval={approval} />
          </MessageScrollerItem>
        ))}
        {pendingApprovals.map((card, index) =>
          card.visibility === 'current' && shownApprovals.has(card.executionId) ? null : (
            <ReadToolCard
              key={card.visibility === 'current' ? card.executionId : index}
              card={card}
              openPage={openSource}
              approval={approval}
            />
          ),
        )}
        {recentDecisions.map((receipt) => (
          <ReadToolCard
            key={receipt.executionId}
            card={{
              visibility: 'current',
              notice: '当前可见结果',
              conversationId: receipt.conversationId,
              executionId: receipt.executionId,
              toolName: receipt.toolName,
              riskTier: 'write',
              approvalStatus: receipt.approvalStatus,
              executionStatus: receipt.executionStatus,
              expiresAt: null,
              args: null,
              result: null,
            }}
            openPage={openSource}
            approval={approval}
          />
        ))}
        {busy && (
          <p className="text-muted-foreground animate-pulse text-xs" role="status">
            {m.ai_generating()}
          </p>
        )}
        {!isEmpty && !busy && !disabled && chat.status === 'ready' && (
          <Suggestions items={followUps} onSelect={send} />
        )}
      </Conversation>
      <div className="shrink-0 space-y-2 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {archived && (
          <p role="status" className="text-muted-foreground text-xs">
            {m.ai_archived()}
          </p>
        )}
        {conflict && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2">
            <p role="alert" className="text-sm">
              {m.ai_model_conflict()}
            </p>
            <Button size="sm" variant="secondary" onClick={() => selectConversation(null)}>
              {m.ai_new()}
            </Button>
          </div>
        )}
        {chat.error && !archived && !conflict && (
          <p role="alert" className="text-destructive text-xs">
            {errorText} {traceId && m.ai_show_trace({ trace: traceId })}
          </p>
        )}
        {continuation && !initialLoadError && (
          <p role="status" className="text-muted-foreground text-xs">
            {continuation}
          </p>
        )}
        {!initialLoadError && toolErrors.length > 0 && (
          <ul role="alert" className="text-destructive space-y-1 text-xs">
            {toolErrors.map(({ toolName, message }, index) => (
              <li key={index}>
                {getToolLabel(toolName)}：{message}
              </li>
            ))}
          </ul>
        )}
        {models.isError && (
          <Button size="xs" variant="ghost" onClick={() => void models.refetch()}>
            {m.ai_models_error()}
          </Button>
        )}
        {models.isSuccess && !model && (
          <p className="text-muted-foreground text-xs">{m.ai_no_models()}</p>
        )}
        <PromptInput
          inputRef={inputRef}
          draft={draft}
          onDraftChange={setDraft}
          model={
            <>
              <ModelSelector
                models={models.data ?? []}
                selected={model}
                disabled={busy || Boolean(archived)}
                onSelect={(id) => {
                  setConflict(false)
                  chat.clearError()
                  useAiAssistantStore.getState().selectModel(id)
                }}
              />
              {model?.supportsReasoningEffort && (
                <ReasoningEffortSelector
                  effort={selectedEffort ?? 'high'}
                  disabled={busy || Boolean(archived)}
                  onSelect={useAiAssistantStore.getState().selectReasoningEffort}
                />
              )}
            </>
          }
          context={
            <Context
              usedTokens={historyId === null && activeId === null ? 0 : contextUsage?.usedTokens}
              contextWindowTokens={model?.contextWindowTokens}
            />
          }
          disabled={Boolean(archived || conflict || !model || (loadingHistory && !busy))}
          busy={busy}
          onSend={() => send(draft)}
          onStop={() => void chat.stop()}
        />
      </div>
    </DrawerSurface>
  )
}
