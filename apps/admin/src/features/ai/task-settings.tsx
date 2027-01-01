import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { SlidersHorizontal } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import type { AiConversationDetailSchema } from '@verluma/contract'

type TaskPreferences = z.output<typeof AiConversationDetailSchema>['taskPreferences']

export function TaskSettings({
  conversationId,
  messageId,
  taskPreferences,
  modelChanged,
  canReconcile,
  busy,
}: {
  readonly conversationId: string
  readonly messageId: string
  readonly taskPreferences: TaskPreferences
  readonly modelChanged: boolean
  readonly canReconcile: boolean
  readonly busy: boolean
}) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const active = taskPreferences?.preferences
  const [style, setStyle] = useState(active?.style ?? 'brief')
  const [answerOnly, setAnswerOnly] = useState(active?.answerOnly ?? true)
  const save = useMutation({
    ...orpc.ai.setTaskPreferences.mutationOptions(),
    retry: false,
    onSuccess: (_, input) => {
      setOpen(false)
      toast.success(input.preferences ? m.ai_task_applied() : m.ai_task_revoked())
    },
    onSettled: () =>
      client.invalidateQueries({
        queryKey: orpc.ai.getConversation.key({ input: { id: conversationId } }),
      }),
  })
  const check = useMutation({
    ...orpc.ai.reconcileProposal.mutationOptions(),
    retry: false,
  })
  const waiting = busy || save.isPending || check.isPending
  const title = active ? m.ai_task_active() : m.ai_task_settings()
  const target = taskPreferences?.pointer ?? { version: 0, messageId }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setStyle(active?.style ?? 'brief')
          setAnswerOnly(active?.answerOnly ?? true)
          check.reset()
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant={active ? 'secondary' : 'ghost'}
            title={title}
            aria-label={title}
            disabled={waiting}
          />
        }
      >
        <SlidersHorizontal />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        className="max-h-[min(28rem,var(--available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto p-3"
      >
        <p className="font-medium">{m.ai_task_settings()}</p>
        <p className="text-muted-foreground text-xs">{m.ai_task_scope()}</p>
        {modelChanged && (
          <p role="status" className="text-xs">
            {m.ai_task_model_mismatch()}
          </p>
        )}
        <RadioGroup
          aria-label={m.ai_task_settings()}
          disabled={waiting || modelChanged}
          value={style}
          onValueChange={(value) => {
            if (value === 'brief' || value === 'steps') {
              setStyle(value)
            }
          }}
        >
          <Label>
            <RadioGroupItem value="brief" />
            {m.ai_task_brief()}
          </Label>
          <Label>
            <RadioGroupItem value="steps" />
            {m.ai_task_steps()}
          </Label>
        </RadioGroup>
        <Label>
          <Checkbox
            checked={answerOnly}
            onCheckedChange={setAnswerOnly}
            disabled={waiting || modelChanged}
          />
          {m.ai_task_read_only()}
        </Label>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={waiting || modelChanged}
            onClick={() =>
              save.mutate({ conversationId, ...target, preferences: { style, answerOnly } })
            }
          >
            {m.ai_task_apply()}
          </Button>
          {active && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={waiting}
              onClick={() => save.mutate({ conversationId, ...target, preferences: null })}
            >
              {m.ai_task_revoke()}
            </Button>
          )}
        </div>
        {canReconcile && (
          <div className="space-y-2 border-t pt-2">
            <p className="text-muted-foreground text-xs">{m.ai_task_check_hint()}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-auto max-w-full whitespace-normal"
              disabled={waiting}
              onClick={() =>
                check.mutate(
                  { conversationId, messageId },
                  {
                    onSuccess(result) {
                      if (result.status === 'located') {
                        setOpen(false)
                        window.dispatchEvent(
                          new CustomEvent('verluma:proposal', { detail: { id: result.id } }),
                        )
                      }
                    },
                  },
                )
              }
            >
              {m.ai_task_check()}
            </Button>
            {check.data?.status === 'unknown' && (
              <p role="status" className="text-muted-foreground text-xs">
                {m.ai_task_check_unknown()}
              </p>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
