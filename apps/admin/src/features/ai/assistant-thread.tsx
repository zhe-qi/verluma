import { Context } from '@/components/ai-elements/context'
import { Conversation } from '@/components/ai-elements/conversation'
import { ModelSelector, ReasoningEffortSelector } from '@/components/ai-elements/model-selector'
import { PromptInput } from '@/components/ai-elements/prompt-input'
import { Suggestions } from '@/components/ai-elements/suggestion'
import type { AiToolTarget } from '@/components/ai-elements/tool-result-cards'
import { evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { MessageScrollerItem } from '@/components/ui/message-scroller'
import { SheetHeader } from '@/components/ui/sheet'
import { orpc } from '@/lib/orpc'
import { normalizeTabKey } from '@/lib/route-tabs'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore, type AiTableTarget } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useChat } from '@ai-sdk/react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import {
  Activity,
  ChartNoAxesCombined,
  ClipboardList,
  Search,
  SquarePen,
  Users,
  Pin,
  PinOff,
  Plus,
  Sparkles,
  X,
} from 'lucide-react'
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
  getTurnDiagnosis,
  withTurnDiagnosis,
  HistoryChatMessage,
  LiveChatMessage,
  ReadToolCard,
  type ApprovalControls,
} from './chat-messages'
import {
  AiChatConnectionError,
  AiChatError,
  createAiChatTransport,
  resolveAiModel,
  sendAiPageReadResponse,
  sessionSchema,
  type AiSession,
} from './chat-transport'
import { getAiCommands } from './commands'
import { ConversationHistory, useConversationList } from './conversation-history'
import { captureDictRun } from './dict-run-bridge'
import { DrawerSurface } from './drawer-surface'
import { AdminAiPathnameSchema, navigateToAiPage, resolveAiNavigation } from './navigation'
import { captureAiPageContext, readAiPageContext } from './page-context'
import { continueOnPage } from './page-navigation'
import { useComposerPrediction } from './use-composer-prediction'
import { captureDisableSelection } from './use-disable-selection'
import { captureFormRun } from './use-form-run'
import { captureUserSelection } from './user-selection'
import { useWorkbenchTurn, WorkbenchReceiptCard } from './workbench-turn'

const diagnosisPermissions = ['ai:use', 'user:read', 'role:read'] as const

const continuationSchema = z.object({ message: z.string() })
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
  readonly homeTarget: HTMLElement | null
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

function useAssistantRuntime({
  threadKey,
  historyId,
  open,
  desktop,
  tableTarget,
  homeTarget,
}: ThreadProps) {
  const home = Boolean(homeTarget && !tableTarget)
  const active = open || home
  const workbench = useWorkbenchTurn(threadKey)
  const focusRequested = useAiAssistantStore((state) => state.focusRequested)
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
  const formRun = useRef<ReturnType<typeof captureFormRun>>(undefined)
  const disableSelection = useRef<ReturnType<typeof captureDisableSelection>>(undefined)
  const selection = useRef<ReturnType<typeof captureUserSelection>>(undefined)
  const dictRun = useRef<ReturnType<typeof captureDictRun>>(undefined)
  const navigation = useRef<ReturnType<typeof continueOnPage>>(undefined)
  const navigationCalls = useRef(new Set<string>())
  const lastRequest = useRef<
    ({ id: string; text: string } & Parameters<typeof readAiPageContext>[1]) | null
  >(null)
  const decision = useRef<ApprovalCard | null>(null)
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  const [receipts, setReceipts] = useState<ReadonlyMap<string, ExecutionReceipt>>(() => new Map())
  const [continuation, setContinuation] = useState<string | null>(null)
  const [localTurn, setLocalTurn] = useState<{
    owner: typeof user
    conversationId?: string
    diagnosis?: ReturnType<typeof getTurnDiagnosis>
  } | null>(null)
  const [roundVisible, setRoundVisible] = useState(false)
  const [finishedAfter, setFinishedAfter] = useState<number | null>(null)
  const [rechecking, setRechecking] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  const [draft, setDraft] = useState('')
  const [session, setSession] = useState<AiSession | null>(null)
  const [renamedTitle, setRenamedTitle] = useState<string | null>(null)
  const [streamArchived, setStreamArchived] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [transport] = useState(() =>
    createAiChatTransport((id) => useAiAssistantStore.getState().acceptSession(threadKey, id)),
  )

  const latest = useConversationList(active && historyId === undefined)
  const models = useQuery({ ...orpc.ai.listModels.queryOptions(), enabled: active })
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
      if (
        part.type === 'data-workbench-preview' &&
        'transient' in part &&
        part.transient === true
      ) {
        if (lastRequest.current) {
          workbench.preview(part.data)
        }
      } else if (
        part.type === 'data-workbench-receipt' &&
        'transient' in part &&
        part.transient === true
      ) {
        if (lastRequest.current) {
          workbench.commit(part.data)
        }
      } else if (
        part.type === 'data-workbench-conflict' &&
        'transient' in part &&
        part.transient === true
      ) {
        if (lastRequest.current) {
          workbench.receiveConflict(part.data)
        }
      } else if (part.type === 'data-session') {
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
      } else if (part.type === 'data-proposal' && 'transient' in part && part.transient === true) {
        window.dispatchEvent(new CustomEvent('verluma:proposal', { detail: part.data }))
      } else if (part.type === 'data-form-run') {
        if (lastRequest.current && 'transient' in part && part.transient === true) {
          formRun.current?.receive(part.data)
        }
      } else if (part.type === 'data-disable-selection') {
        if (lastRequest.current && 'transient' in part && part.transient === true) {
          disableSelection.current?.receive(part.data)
        }
      } else if (part.type === 'data-user-selection') {
        if (lastRequest.current && 'transient' in part && part.transient === true) {
          selection.current?.receive(part.data)
        }
      } else if (part.type === 'data-page-run') {
        if (lastRequest.current && 'transient' in part && part.transient === true) {
          dictRun.current?.receive(part.data)
        }
      } else if (part.type === 'data-page-read') {
        const request = AiPageReadRequestSchema.safeParse(part.data).data
        const source = lastRequest.current
        if (request?.navigation && source && 'transient' in part && part.transient === true) {
          if (
            request.navigation.taskId !== source.id ||
            navigationCalls.current.has(request.navigation.callId)
          ) {
            return
          }
          navigationCalls.current.add(request.navigation.callId)
          navigation.current?.()
          navigation.current = continueOnPage(
            request,
            source,
            navigate,
            () => canStartThread(threadKey) && lastRequest.current === source,
            (next) => {
              lastRequest.current = next
            },
          )
        } else if (request && !request.navigation && source) {
          void sendAiPageReadResponse({
            trigger: 'provide-page-context',
            requestId: request.requestId,
            result: readAiPageContext(request, source),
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
      const responseError = error instanceof AiChatError ? error : undefined
      if (
        !canStartThread(threadKey) ||
        (!responseError && !(error instanceof AiChatConnectionError))
      ) {
        return
      }
      const request = lastRequest.current
      if (request) {
        chat.setMessages((messages) => messages.filter(({ id }) => id !== request.id))
      }
      if (responseError?.status === 409 && responseError.code === 'CONFLICT') {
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
      if (responseError?.status === 403) {
        void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      }
      if (responseError?.status === 400) {
        void queryClient.invalidateQueries({ queryKey: orpc.ai.listModels.key() })
      }
    },
    onFinish: ({ message, isAbort, isDisconnect, isError }) => {
      if (canStartThread(threadKey)) {
        workbench.finish()
      }
      const id = useAiAssistantStore.getState().activeConversationId
      if (!canStartThread(threadKey) || !id) {
        return
      }
      if (
        !isAbort &&
        !isDisconnect &&
        !isError &&
        !decision.current &&
        message.role === 'assistant'
      ) {
        prediction.finish(id, message.id)
      }
      const diagnosis = isAbort || isDisconnect || isError ? null : getTurnDiagnosis(message)
      setLocalTurn((turn) =>
        turn && diagnosis ? { ...turn, conversationId: id, diagnosis } : null,
      )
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

  // 只有登录布局卸载、换号、切换会话或撤权才销毁运行时，切换展示位置不停止流。
  const { stop } = chat
  useEffect(
    () => () => {
      navigation.current?.()
      void stop()
    },
    [stop],
  )

  useEffect(() => {
    if (!active || historyId !== undefined || !latest.isSuccess || !canStartThread(threadKey)) {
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
  }, [active, historyId, latest, threadKey])

  const model = resolveAiModel(models.data ?? [], modelPreference, detail.data?.modelId)
  const archived =
    streamArchived || session?.status === 'archived' || detail.data?.status === 'archived'
  const busy = chat.status === 'submitted' || chat.status === 'streaming'
  if (open !== wasOpen) {
    setWasOpen(open)
    setRechecking(open && busy)
    setRoundVisible(open && busy)
    if (!busy) {
      setReceipts(new Map())
      setContinuation(null)
    }
  }
  const detailError = detail.isError && detail.fetchStatus === 'idle'
  const historyError = detailReady && history.isError && history.fetchStatus === 'idle'
  // 历史接口不会返回诊断内容，无法凭隐藏占位区分正常回放和撤权。只在本轮展示期间复核。
  const authority = useQuery({
    // 每次诊断单独核权，不使用登录时或上一轮的允许、拒绝结果。
    ...orpc.auth.me.queryOptions({
      queryKey: [...orpc.auth.me.key(), 'diagnosis', localTurn?.diagnosis?.id],
    }),
    gcTime: 0,
    enabled: open && Boolean(localTurn?.diagnosis),
    staleTime: 0,
    refetchInterval: 2_000,
    networkMode: 'always',
    retry: false,
  })
  // 复核请求挂起或后台计时器暂停时，不可无限延长上一份授权。
  useEffect(() => {
    if (!localTurn?.diagnosis) {
      return
    }
    const timeout = window.setTimeout(() => setLocalTurn(null), 5_000)
    return () => window.clearTimeout(timeout)
  }, [localTurn, authority.dataUpdatedAt])
  const lostAccess =
    localTurn?.diagnosis &&
    (authority.isError ||
      (authority.isSuccess &&
        (authority.data.user.id !== user?.id ||
          authority.data.user.mustChangePassword ||
          authority.data.twoFactorRequired ||
          !evaluateUserPermission(authority.data, diagnosisPermissions, 'all'))))
  if (
    localTurn &&
    (!open || localTurn.owner !== user || archived || detailError || historyError || lostAccess)
  ) {
    setLocalTurn(null)
  }
  const replayReady =
    detailReady && history.isSuccess && !history.isRefetching && history.fetchStatus !== 'paused'
  // 重开期间即使流还在生成，也必须等详情和消息两次核验后再恢复内容。
  if (rechecking && replayReady) {
    setRechecking(false)
  }
  const loadingHistory = historyId === undefined || (open && Boolean(activeId) && !replayReady)
  const disabled = archived || conflict || loadingHistory || !model
  const title = detailReady ? (renamedTitle ?? detail.data.title) : m.ai_title()
  const persisted = finishedAfter !== null && history.dataUpdatedAt > finishedAfter
  const showRound =
    open && !rechecking && !detailError && !historyError && (busy || (roundVisible && !persisted))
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
  const diagnosis =
    authority.isSuccess && localTurn?.conversationId === activeId ? localTurn.diagnosis : null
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

  const turnReceipt = workbench.receipt
  const showReceipt =
    turnReceipt &&
    open &&
    !rechecking &&
    !detailError &&
    !historyError &&
    !hiddenIds.has(turnReceipt.requestId) &&
    (showRound || replayReady) &&
    !historyMessages.some(
      ({ id, toolCards }) =>
        id === turnReceipt.requestId &&
        toolCards.some((card) => card.visibility === 'hidden' || card.toolName === 'editWorkbench'),
    )
  function revokePageActions() {
    formRun.current?.revoke()
    disableSelection.current?.revoke()
    selection.current?.revoke()
    dictRun.current?.revoke()
  }

  function startRound() {
    workbench.begin()
    revokePageActions()
    formRun.current = undefined
    disableSelection.current = undefined
    selection.current = undefined
    dictRun.current = undefined
    prediction.dismiss()
    submitting.current = true
    chat.setMessages([])
    setReceipts(new Map())
    setContinuation(null)
    setFinishedAfter(null)
    setLocalTurn(user ? { owner: user } : null)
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
      !canDecideApproval(card, Date.now())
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
  const starters = home
    ? readCommands.toSorted((a, b) => starterRank(a.id) - starterRank(b.id)).slice(0, 4)
    : []
  const last = storedMessages.at(0)
  const prediction = useComposerPrediction({
    available: Boolean(
      open &&
      model?.supportsPredictions &&
      !draft &&
      !archived &&
      !conflict &&
      !pendingLaunch &&
      !historyError &&
      !detailError,
    ),
    conversationId: activeId,
    pathname,
    visibleMessageId:
      persisted &&
      !showRound &&
      !disabled &&
      last?.role === 'assistant' &&
      last.content.visibility === 'visible' &&
      !pendingApprovals.length
        ? last.id
        : undefined,
  })
  const followUps =
    last?.role === 'assistant' && last.content.visibility === 'visible'
      ? readCommands
          .flatMap(({ followUp }) =>
            followUp &&
            last.toolCards.some(
              (card) =>
                card.visibility === 'current' &&
                card.executionStatus === 'succeeded' &&
                followUp.tools.includes(card.toolName),
            )
              ? [followUp.text()]
              : [],
          )
          .slice(0, 3)
      : []
  const isEmpty = historyMessages.length === 0 && liveMessages.length === 0 && !loadingHistory

  function send(text: string) {
    const value = text.trim()
    if (!value || !model || disabled || busy || submitting.current || !canStartThread(threadKey)) {
      return false
    }
    const store = useAiAssistantStore.getState()
    if (!open) {
      // 先展开核验旧会话，再消费这一次指令。
      store.show({ mode: 'submit', text: value })
      return true
    }
    const id = crypto.randomUUID()
    const route = AdminAiPathnameSchema.safeParse(pathname)
    navigationCalls.current.clear()
    lastRequest.current = { id, text: value, ...captureAiPageContext(pathname) }
    startRound()
    if (model.supportsTools) {
      formRun.current = captureFormRun(threadKey, pathname)
    }
    if (pathname === '/system/users' && model.supportsTools) {
      disableSelection.current = captureDisableSelection(threadKey)
      selection.current = captureUserSelection(threadKey)
    }
    if (pathname === '/system/dicts' && model.supportsTools) {
      dictRun.current = captureDictRun(threadKey)
    }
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
            selectionView: selection.current?.view,
            disableView: disableSelection.current?.view,
            formView: formRun.current?.view,
            dictView: dictRun.current?.view,
            browserPageRead: model.supportsTools ? true : undefined,
          },
        },
      )
      .finally(() => {
        submitting.current = false
        navigation.current?.()
        lastRequest.current = null
      })
    return true
  }

  function selectConversation(id: string | null) {
    if (busy || !canStartThread(threadKey)) {
      return
    }
    const store = useAiAssistantStore.getState()
    if (id === null || activeId !== id) {
      store.selectConversation(id)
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
    revokePageActions()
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

  useEffect(() => {
    if (open && focusRequested && !disabled) {
      if (home) {
        inputRef.current?.focus()
      }
      useAiAssistantStore.setState({ focusRequested: false })
    }
  }, [focusRequested, home, disabled, open])

  const initialLoadError =
    historyId === undefined
      ? latest.isError || latest.isFetchNextPageError
      : detailError || historyError
  const errorText =
    chat.error instanceof AiChatError
      ? chat.error.message || m.ai_chat_failed()
      : m.ai_chat_failed()
  const traceId = chat.error instanceof AiChatError ? chat.error.traceId : undefined
  return {
    home,
    pinned,
    busy,
    selectConversation,
    starters,
    conversations: {
      title,
      activeId,
      busy,
      onSelect: selectConversation,
      onRename: (id: string, nextTitle: string) => {
        if (id === activeId) {
          setRenamedTitle(nextTitle)
        }
      },
    },
    transcript: {
      pagination: {
        hasEarlier: replayReady && history.hasNextPage,
        loadingEarlier: history.isFetchingNextPage,
        earlierError: history.isFetchNextPageError,
        loadEarlier: () => void history.fetchNextPage({ cancelRefetch: false }),
      },
      retry: initialLoadError
        ? () => {
            if (historyId === undefined) {
              void (latest.isFetchNextPageError ? latest.fetchNextPage() : latest.refetch())
            } else if (detail.isError) {
              void detail.refetch()
            } else {
              void history.refetch()
            }
          }
        : null,
      loadingHistory,
      isEmpty,
      suggestions,
      send,
      historyMessages: historyMessages.map((message) =>
        diagnosis && message === last ? withTurnDiagnosis(message, diagnosis) : message,
      ),
      openSource,
      approval,
      liveMessages,
      pendingApprovals: pendingApprovals.filter(
        (card) => card.visibility !== 'current' || !shownApprovals.has(card.executionId),
      ),
      recentDecisions,
      followUps:
        !model?.supportsPredictions && !showRound && !disabled && chat.status === 'ready'
          ? followUps
          : [],
      busy,
      previewing: workbench.previewing,
      workbenchConflict: replayReady && !busy ? workbench.conflict : null,
      receipt: showReceipt ? turnReceipt : null,
      retryReceipt: workbench.lookupFailed ? workbench.retry : null,
    },
    composer: {
      archived,
      conflict,
      error: open && chat.error && !loadingHistory && !archived && !conflict ? errorText : null,
      traceId,
      continuation: open && !initialLoadError && !loadingHistory ? continuation : null,
      model,
      models,
      selectedEffort,
      selectModel: (id: string) => {
        setConflict(false)
        chat.clearError()
        useAiAssistantStore.getState().selectModel(id)
      },
      usedTokens: historyId === null && activeId === null ? 0 : contextUsage?.usedTokens,
      input: {
        inputRef,
        draft,
        prediction: prediction.text,
        onDismissPrediction: prediction.dismiss,
        onDraftChange: (value: string) => {
          revokePageActions()
          setDraft(value)
        },
        busy,
        disabled: Boolean(archived || conflict || !model || (loadingHistory && !busy)),
        onSend: () => send(draft),
        onStop: () => {
          revokePageActions()
          navigation.current?.()
          void chat.stop()
        },
      },
    },
  }
}

export function AssistantThread(props: ThreadProps) {
  const { desktop, open, tableTarget } = props
  const runtime = useAssistantRuntime(props)
  const { home, pinned, busy, conversations, selectConversation, transcript, composer } = runtime
  if (home) {
    return (
      <DrawerSurface desktop={desktop} open={open} tableTarget={tableTarget}>
        <AgentPage runtime={runtime} />
      </DrawerSurface>
    )
  }
  const pinLabel = pinned ? m.ai_float() : m.ai_dock()

  return (
    <DrawerSurface desktop={desktop} open={open} tableTarget={tableTarget}>
      <SheetHeader
        data-ai-move-handle=""
        className="min-w-0 shrink-0 flex-row items-center gap-1 border-b px-3 py-2 group-data-[ai-mode=floating]/assistant:cursor-grab group-data-[ai-mode=floating]/assistant:touch-none group-data-[ai-mode=floating]/assistant:select-none"
      >
        <div className="min-w-0 flex-1">
          <ConversationHistory {...conversations} />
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
      {open && <AssistantMessages {...transcript} />}
      <AssistantComposer {...composer} newConversation={() => selectConversation(null)} />
    </DrawerSurface>
  )
}

type Runtime = ReturnType<typeof useAssistantRuntime>

const starterIcons = new Map([
  ['dashboard', ChartNoAxesCombined],
  ['users', Users],
  ['audit', ClipboardList],
  ['ops', Activity],
])

function starterRank(id: string) {
  const rank = [...starterIcons.keys()].indexOf(id)
  return rank < 0 ? starterIcons.size : rank
}

function AgentPage({ runtime }: { readonly runtime: Runtime }) {
  const { conversations, selectConversation, transcript, composer, busy, starters } = runtime
  const welcome =
    transcript.isEmpty &&
    !busy &&
    !transcript.retry &&
    !transcript.pendingApprovals.length &&
    !transcript.recentDecisions.length &&
    !transcript.receipt &&
    !transcript.retryReceipt &&
    !transcript.workbenchConflict &&
    !transcript.previewing &&
    !composer.archived &&
    !composer.error
  return (
    <>
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-3 pb-2">
        <div className="min-w-0">
          <ConversationHistory {...conversations} page />
        </div>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 rounded-full px-3"
          disabled={busy}
          onClick={() => selectConversation(null)}
        >
          <SquarePen />
          {m.ai_new()}
        </Button>
      </header>
      <div className={cn('flex min-h-0 flex-1 flex-col', welcome && 'overflow-y-auto')}>
        {welcome ? (
          <h1 className="mt-auto shrink-0 pt-6 pb-5 text-center text-2xl font-semibold tracking-tight text-balance sm:pb-7 sm:text-3xl">
            {m.ai_agent_welcome()}
          </h1>
        ) : (
          <AssistantMessages {...transcript} page />
        )}
        <div className="mx-auto w-full max-w-3xl shrink-0 sm:px-4">
          <AssistantComposer {...composer} page newConversation={() => selectConversation(null)} />
        </div>
        {welcome && (
          <div className="mx-auto mb-auto flex max-w-3xl shrink-0 flex-wrap justify-center gap-2 pt-1 pb-10 sm:pb-[12dvh]">
            {starters.map(({ id, label }) => {
              const Icon = starterIcons.get(id) ?? Search
              return (
                <Button
                  key={id}
                  size="sm"
                  variant="outline"
                  className="text-muted-foreground h-9 rounded-full px-3 font-normal shadow-none"
                  disabled={composer.input.disabled}
                  onClick={() => transcript.send(label())}
                >
                  <Icon className="text-primary" />
                  {label()}
                </Button>
              )
            })}
          </div>
        )}
      </div>
    </>
  )
}

function AssistantMessages({
  page = false,
  pagination,
  retry,
  loadingHistory,
  isEmpty,
  suggestions,
  send,
  historyMessages,
  openSource,
  approval,
  liveMessages,
  pendingApprovals,
  recentDecisions,
  followUps,
  busy,
  previewing,
  workbenchConflict,
  receipt,
  retryReceipt,
}: Runtime['transcript'] & { readonly page?: boolean }) {
  return (
    <Conversation {...pagination} page={page}>
      {retry ? (
        <Button variant="ghost" className="self-center" onClick={retry}>
          {m.ai_load_failed()}
        </Button>
      ) : (
        loadingHistory && (
          <p className="text-muted-foreground px-1 text-sm" role="status">
            {m.common_loading()}
          </p>
        )
      )}
      {isEmpty && !page && (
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
      {pendingApprovals.map((card, index) => (
        <ReadToolCard
          key={card.visibility === 'current' ? card.executionId : index}
          card={card}
          openPage={openSource}
          approval={approval}
        />
      ))}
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
      {workbenchConflict && (
        <div role="alert" className="flex flex-wrap gap-2 rounded-xl border p-3 text-sm">
          <p>{m.dashboard_workbench_conflict()}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => openSource({ pathname: '/dashboard' })}
          >
            {m.dashboard_workbench_latest()}
          </Button>
          <Button size="sm" disabled={workbenchConflict.saving} onClick={workbenchConflict.save}>
            {m.dashboard_workbench_history_only()}
          </Button>
          {workbenchConflict.failed && <span>{m.ai_workbench_failed()}</span>}
        </div>
      )}
      {receipt && <WorkbenchReceiptCard receipt={receipt} openPage={openSource} />}
      {retryReceipt && (
        <Button size="sm" variant="ghost" onClick={retryReceipt}>
          {m.ai_load_failed()}
        </Button>
      )}
      {previewing && (
        <p role="status" className="text-sm">
          {m.ai_workbench_preview()}
        </p>
      )}
      {busy && (
        <p className="text-muted-foreground animate-pulse text-xs" role="status">
          {m.ai_generating()}
        </p>
      )}
      {followUps.length > 0 && <Suggestions items={followUps} onSelect={send} />}
    </Conversation>
  )
}

function AssistantComposer({
  page = false,
  archived,
  conflict,
  error,
  traceId,
  continuation,
  model,
  models,
  selectedEffort,
  selectModel,
  usedTokens,
  input,
  newConversation,
}: Runtime['composer'] & { readonly page?: boolean; readonly newConversation: () => void }) {
  return (
    <div
      className={cn(
        'shrink-0 space-y-2 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]',
        page && 'px-0 pb-[max(0.5rem,env(safe-area-inset-bottom))]',
      )}
    >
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
          <Button size="sm" variant="secondary" onClick={newConversation}>
            {m.ai_new()}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error} {traceId && m.ai_show_trace({ trace: traceId })}
        </p>
      )}
      {continuation && (
        <p role="status" className="text-muted-foreground text-xs">
          {continuation}
        </p>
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
        {...input}
        page={page}
        model={
          <>
            <ModelSelector
              models={models.data ?? []}
              selected={model}
              disabled={input.busy || Boolean(archived)}
              onSelect={selectModel}
            />
            {model?.supportsReasoningEffort && (
              <ReasoningEffortSelector
                effort={selectedEffort ?? 'high'}
                disabled={input.busy || Boolean(archived)}
                onSelect={useAiAssistantStore.getState().selectReasoningEffort}
              />
            )}
          </>
        }
        context={
          <Context usedTokens={usedTokens} contextWindowTokens={model?.contextWindowTokens} />
        }
      />
    </div>
  )
}
