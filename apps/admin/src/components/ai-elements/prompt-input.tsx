import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@/components/ui/input-group'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { ArrowUp, Square, X } from 'lucide-react'
import type { ReactNode, Ref } from 'react'

export function PromptInput({
  page = false,
  inputRef,
  draft,
  prediction,
  onDismissPrediction,
  onDraftChange,
  model,
  context,
  disabled,
  busy,
  onSend,
  onStop,
}: {
  readonly page?: boolean
  readonly inputRef: Ref<HTMLTextAreaElement>
  readonly draft: string
  readonly prediction?: string | null
  readonly onDismissPrediction?: () => void
  readonly onDraftChange: (text: string) => void
  readonly model: ReactNode
  readonly context: ReactNode
  readonly disabled: boolean
  readonly busy: boolean
  readonly onSend: () => void
  readonly onStop: () => void
}) {
  const suggestion = !busy && !disabled && !draft ? prediction : null
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled && !busy && draft.trim()) {
          onSend()
        }
      }}
    >
      <InputGroup
        className={cn(
          'bg-card rounded-xl',
          page && 'rounded-3xl p-1 shadow-sm sm:p-1.5',
          page &&
            !disabled &&
            'has-disabled:bg-card has-disabled:opacity-100 dark:has-disabled:bg-card',
        )}
      >
        <InputGroupTextarea
          ref={inputRef}
          aria-label={m.ai_prompt()}
          placeholder={suggestion || (page ? m.ai_agent_prompt() : m.ai_prompt())}
          aria-keyshortcuts={suggestion ? 'Tab Escape' : undefined}
          dir="auto"
          value={draft}
          maxLength={8000}
          rows={2}
          disabled={disabled}
          className={cn(
            'max-h-40 min-h-14 p-3',
            page && 'min-h-16 md:min-h-20 md:text-base',
            suggestion && 'pe-16 pointer-coarse:placeholder:text-transparent',
          )}
          onCompositionStart={onDismissPrediction}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
              return
            }
            if (
              suggestion &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey
            ) {
              if (event.key === 'Tab') {
                event.preventDefault()
                onDraftChange(suggestion)
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                onDismissPrediction?.()
                return
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
        />
        {suggestion && (
          <>
            <InputGroupButton
              className="text-muted-foreground absolute end-2 top-2 h-7 px-2 pointer-coarse:start-1 pointer-coarse:end-10 pointer-coarse:h-auto pointer-coarse:items-start pointer-coarse:border-0 pointer-coarse:bg-transparent pointer-coarse:py-1 pointer-coarse:pe-0"
              variant="outline"
              aria-label={m.ai_prediction_accept({ text: suggestion })}
              onClick={(event) => {
                event.currentTarget.form?.querySelector('textarea')?.focus()
                onDraftChange(suggestion)
              }}
            >
              <kbd className="text-xs pointer-coarse:hidden">Tab</kbd>
              <span
                dir="auto"
                className="hidden min-w-0 flex-1 text-start text-base font-normal wrap-anywhere whitespace-normal md:text-sm pointer-coarse:block"
              >
                {suggestion}
              </span>
            </InputGroupButton>
            <InputGroupButton
              className="text-muted-foreground absolute end-1 top-1 hidden pointer-coarse:inline-flex"
              size="icon-sm"
              aria-label={m.ai_prediction_dismiss()}
              onClick={(event) => {
                onDismissPrediction?.()
                event.currentTarget.form?.querySelector('textarea')?.focus()
              }}
            >
              <X />
            </InputGroupButton>
          </>
        )}
        <InputGroupAddon align="block-end" className="gap-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {model}
            {context}
          </div>
          <InputGroupButton
            aria-label={busy ? m.ai_stop() : m.ai_send()}
            size="icon-sm"
            variant="default"
            className={cn('shrink-0 self-end rounded-full', page && 'size-9 [&_svg]:size-5')}
            type={busy ? 'button' : 'submit'}
            disabled={!busy && (disabled || !draft.trim())}
            onClick={busy ? onStop : undefined}
          >
            {busy ? <Square /> : <ArrowUp />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  )
}
