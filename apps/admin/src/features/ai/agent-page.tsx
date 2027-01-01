import { Context } from '@/components/ai-elements/context'
import { PromptInput } from '@/components/ai-elements/prompt-input'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { noop } from '@tanstack/react-query'
import { SquarePen } from 'lucide-react'
import type { ReactNode } from 'react'

import { AgentStarters } from './agent-starters'
import { ConversationHistory } from './conversation-history'
import { MemorySettings } from './memory-settings'
import type { useAssistantRuntime } from './use-assistant-runtime'

type Runtime = ReturnType<typeof useAssistantRuntime>

// 运行时就绪前不接收会因切换会话而丢失的输入。
function PendingComposer() {
  return (
    <div className="pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      <PromptInput
        page
        inputRef={null}
        disabled
        busy={false}
        draft=""
        model={<span className="px-2 text-sm font-medium">{m.ai_select_model()}</span>}
        context={<Context usedTokens={undefined} contextWindowTokens={undefined} />}
        onDraftChange={noop}
        onSend={noop}
        onStop={noop}
      />
    </div>
  )
}

export function AgentPage({
  runtime,
  messages,
  children,
}: {
  readonly runtime?: Runtime
  readonly messages?: ReactNode
  readonly children?: ReactNode
}) {
  const welcome = !messages
  const conversations = runtime?.conversations ?? {
    title: m.ai_history(),
    activeId: null,
    busy: false,
    onSelect: useAiAssistantStore.getState().selectConversation,
    onRename: noop,
  }
  return (
    <>
      <header className="flex min-w-0 shrink-0 items-center justify-between gap-3 pb-2">
        <div className="min-w-0 flex-1">
          <ConversationHistory {...conversations} page />
        </div>
        {runtime && <MemorySettings />}
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 rounded-full px-3"
          disabled={conversations.busy}
          onClick={() => conversations.onSelect(null)}
        >
          <SquarePen />
          {m.ai_new()}
        </Button>
      </header>
      <div className={cn('flex min-h-0 flex-1 flex-col', welcome && 'overflow-y-auto')}>
        {welcome ? (
          <h1 className="mt-auto shrink-0 pt-6 pb-4 text-center text-2xl font-semibold tracking-tight text-balance sm:pb-5 sm:text-3xl">
            {m.ai_agent_welcome()}
          </h1>
        ) : (
          messages
        )}
        <div
          className={cn('mx-auto w-full shrink-0 sm:px-4', welcome ? 'max-w-[54rem]' : 'max-w-3xl')}
        >
          {children ?? <PendingComposer />}
        </div>
        {welcome && <AgentStarters runtime={runtime} />}
      </div>
    </>
  )
}
