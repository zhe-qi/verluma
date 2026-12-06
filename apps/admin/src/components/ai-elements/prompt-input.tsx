import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from '@/components/ui/input-group'
import { m } from '@/paraglide/messages.js'
import { ArrowUp, Square } from 'lucide-react'
import type { ReactNode, Ref } from 'react'

export function PromptInput({
  inputRef,
  draft,
  onDraftChange,
  model,
  context,
  disabled,
  busy,
  onSend,
  onStop,
}: {
  readonly inputRef: Ref<HTMLTextAreaElement>
  readonly draft: string
  readonly onDraftChange: (text: string) => void
  readonly model: ReactNode
  readonly context: ReactNode
  readonly disabled: boolean
  readonly busy: boolean
  readonly onSend: () => void
  readonly onStop: () => void
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled && !busy && draft.trim()) {
          onSend()
        }
      }}
    >
      <InputGroup className="bg-card rounded-xl">
        <InputGroupTextarea
          ref={inputRef}
          aria-label={m.ai_prompt()}
          placeholder={m.ai_prompt()}
          dir="auto"
          value={draft}
          maxLength={8000}
          rows={2}
          disabled={disabled}
          className="max-h-40 min-h-14 p-3"
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <InputGroupAddon align="block-end" className="gap-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {model}
            {context}
          </div>
          <InputGroupButton
            aria-label={busy ? m.ai_stop() : m.ai_send()}
            size="icon-sm"
            variant="default"
            className="shrink-0 self-end rounded-full"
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
