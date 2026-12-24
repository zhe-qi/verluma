import { Context } from '@/components/ai-elements/context'
import { Conversation } from '@/components/ai-elements/conversation'
import { ModelSelector, ReasoningEffortSelector } from '@/components/ai-elements/model-selector'
import { PromptInput } from '@/components/ai-elements/prompt-input'
import { Suggestions } from '@/components/ai-elements/suggestion'
import { Button } from '@/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { MessageScrollerItem } from '@/components/ui/message-scroller'
import { SheetHeader } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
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

import { HistoryChatMessage, LiveChatMessage, ReadToolCard } from './chat-messages'
import { ConversationHistory } from './conversation-history'
import { DrawerSurface } from './drawer-surface'
import { useAssistantRuntime, type ThreadProps } from './use-assistant-runtime'
import { WorkbenchReceiptCard } from './workbench-turn'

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
  const { conversations, selectConversation, transcript, composer, busy, readCommands } = runtime
  const starters = readCommands
    .toSorted((a, b) => starterRank(a.id) - starterRank(b.id))
    .slice(0, 4)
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
          <p
            className={cn(
              'text-muted-foreground px-1 text-sm',
              page && 'animate-in fade-in fill-mode-backwards delay-200',
            )}
            role="status"
          >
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
  answerOnly,
  toggleAnswerOnly,
  undo,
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
      {undo && (
        <Button variant="outline" size="xs" onClick={undo}>
          {m.ai_undo_filters()}
        </Button>
      )}
      <PromptInput
        {...input}
        page={page}
        model={
          <>
            {model?.supportsTools && (
              <Button
                type="button"
                size="xs"
                variant={answerOnly ? 'secondary' : 'ghost'}
                aria-pressed={answerOnly}
                disabled={input.busy || Boolean(archived)}
                title={m.ai_answer_only_hint()}
                onClick={toggleAnswerOnly}
              >
                {m.ai_answer_only()}
              </Button>
            )}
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
