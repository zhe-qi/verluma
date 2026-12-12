import { Badge } from '@/components/ui/badge'
import { Command, CommandEmpty, CommandItem, CommandList } from '@/components/ui/command'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu-radio'
import { InputGroupButton } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { m } from '@/paraglide/messages.js'
import { Command as Cmdk } from 'cmdk'
import { Check, ChevronDown, ChevronsUpDown } from 'lucide-react'
import { useState } from 'react'
import type { z } from 'zod'

import {
  AiReasoningEffortSchema,
  type AiModelsSchema,
  type AiReasoningEffort,
} from '@verluma/contract'

type AiModel = z.infer<typeof AiModelsSchema>[number]

export function ModelSelector({
  models,
  selected,
  disabled,
  onSelect,
}: {
  readonly models: readonly AiModel[]
  readonly selected: AiModel | undefined
  readonly disabled: boolean
  readonly onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (models.length < 2) {
    return (
      <div aria-label={m.ai_select_model()} className="flex min-w-0 items-center px-2 text-sm">
        <span className="truncate font-medium">{selected?.label ?? m.ai_select_model()}</span>
      </div>
    )
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={m.ai_select_model()}
        title={selected?.providerName}
        disabled={disabled}
        render={
          <InputGroupButton size="sm" className="max-w-full min-w-0 shrink justify-start px-2" />
        }
      >
        <span className="truncate">{selected?.label ?? m.ai_select_model()}</span>
        <ChevronsUpDown />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="max-w-[calc(100vw-2rem)] p-1">
        <Command label={m.ai_select_model()}>
          <Cmdk.Input
            placeholder={m.ai_search_models()}
            className="h-9 min-w-0 border-b bg-transparent px-2 outline-none"
          />
          <CommandList className="max-h-60 px-1 py-1">
            <CommandEmpty className="p-2 text-sm">{m.ai_no_models()}</CommandEmpty>
            {models.map((model) => (
              <CommandItem
                key={model.id}
                value={model.id}
                keywords={[model.label, model.providerName]}
                onSelect={() => {
                  onSelect(model.id)
                  setOpen(false)
                }}
                className="gap-2 p-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate">{model.label}</div>
                  <div className="text-muted-foreground truncate text-xs">{model.providerName}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {model.supportsReasoning && (
                      <Badge variant="secondary">{m.ai_reasoning()}</Badge>
                    )}
                    {model.supportsTools && <Badge variant="secondary">{m.ai_tools()}</Badge>}
                  </div>
                </div>
                {selected?.id === model.id && <Check className="size-4 shrink-0" />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

export function ReasoningEffortSelector({
  effort,
  disabled,
  onSelect,
}: {
  readonly effort: AiReasoningEffort
  readonly disabled: boolean
  readonly onSelect: (effort: AiReasoningEffort) => void
}) {
  const labels: Record<AiReasoningEffort, string> = {
    off: m.ai_effort_off(),
    low: m.ai_effort_low(),
    high: m.ai_effort_high(),
    max: m.ai_effort_max(),
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<InputGroupButton size="sm" className="shrink-0 px-2" />}
        disabled={disabled}
        aria-label={m.ai_effort_accessible({ level: labels[effort] })}
      >
        {m.ai_effort_current({ level: labels[effort] })}
        <ChevronDown className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start">
        <DropdownMenuRadioGroup
          aria-label={m.ai_effort_title()}
          value={effort}
          onValueChange={(value: unknown) => {
            const selected = AiReasoningEffortSchema.safeParse(value)
            if (selected.success) {
              onSelect(selected.data)
            }
          }}
        >
          {AiReasoningEffortSchema.options.map((value) => (
            <DropdownMenuRadioItem key={value} value={value} closeOnClick>
              {labels[value]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
