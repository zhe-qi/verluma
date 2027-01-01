import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { orpc, type orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Brain } from 'lucide-react'
import { useState } from 'react'

type Memory = Awaited<ReturnType<typeof orpcClient.ai.getMemory>>
type Preference = NonNullable<Memory['preference']>

export function MemorySettings() {
  return (
    <Can permission="ai:use">
      <MemoryPopover />
    </Can>
  )
}

function MemoryPopover() {
  const [open, setOpen] = useState(false)
  const client = useQueryClient()
  const options = orpc.ai.getMemory.queryOptions({ input: {} })
  const memory = useQuery({
    ...options,
    retry: false,
    refetchInterval: ({ state: { data } }) =>
      open && data?.available && (data.status === 'pending' || data.cleanupPending) ? 3000 : false,
  })
  const change = useMutation({
    ...orpc.ai.changeMemory.mutationOptions(),
    retry: false,
    onMutate: () => client.getQueryCache().find({ queryKey: options.queryKey }),
    onSuccess: async (next, _, original) => {
      // 切换账号或撤权后，迟到的写入回执不能覆盖新主体的偏好。
      if (!original || client.getQueryCache().find({ queryKey: options.queryKey }) !== original) {
        return
      }
      await client.cancelQueries({ queryKey: options.queryKey })
      if (client.getQueryCache().find({ queryKey: options.queryKey }) === original) {
        client.setQueryData(options.queryKey, (current) =>
          current && current.version > next.version ? current : next,
        )
      }
    },
  })
  const state = memory.data
  if (!state || (!state.available && !state.preference && !state.cleanupPending)) {
    return null
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) {
          void memory.refetch()
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            title={m.ai_memory_title()}
            aria-label={m.ai_memory_title()}
          />
        }
      >
        <Brain />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-(--available-height) w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-4"
      >
        <p className="font-medium">{m.ai_memory_title()}</p>
        <MemoryEditor
          key={state.version}
          state={state}
          busy={change.isPending}
          submit={(value) =>
            change.mutate(
              { change: value, expectedVersion: state.version },
              {
                onError: () => void memory.refetch(),
              },
            )
          }
        />
      </PopoverContent>
    </Popover>
  )
}

function MemoryEditor({
  state,
  busy,
  submit,
}: {
  readonly state: Memory
  readonly busy: boolean
  readonly submit: (value: Parameters<typeof orpcClient.ai.changeMemory>[0]['change']) => void
}) {
  const [draft, setDraft] = useState(state.preference)
  const [confirm, setConfirm] = useState(false)
  const labels = {
    table: m.ai_memory_table(),
    list: m.ai_memory_list(),
    examples: m.ai_memory_examples(),
    definition: m.ai_memory_definition(),
    checklist: m.ai_memory_checklist(),
    summary: m.ai_memory_summary(),
  } satisfies Record<Preference, string>
  const statuses = {
    empty: m.ai_memory_empty(),
    pending: m.ai_memory_pending(),
    saved: m.ai_memory_saved(),
  } satisfies Record<Memory['status'], string>
  return (
    <>
      <p className="text-muted-foreground text-xs">
        {state.available ? m.ai_memory_scope() : m.ai_memory_offline()}
      </p>
      <div role="status" aria-label={m.ai_memory_title()} className="space-y-1 text-sm">
        <p className="text-muted-foreground text-xs">{statuses[state.status]}</p>
        {state.preference && <p className="font-medium">{labels[state.preference]}</p>}
        {!state.enabled && state.preference && <p>{m.ai_memory_paused()}</p>}
        {state.cleanupPending && <p>{m.ai_memory_cleanup()}</p>}
      </div>
      {confirm ? (
        <>
          <p>{m.ai_memory_confirm()}</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
              {m.common_cancel()}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => submit('delete')}
            >
              {m.common_confirm()}
            </Button>
          </div>
        </>
      ) : (
        <>
          {state.available && state.enabled && (
            <RadioGroup
              aria-label={m.ai_memory_title()}
              disabled={busy}
              value={draft}
              onValueChange={(value) => {
                const selected = (Object.keys(labels) as Preference[]).find((key) => key === value)
                if (selected) {
                  setDraft(selected)
                }
              }}
            >
              {Object.entries(labels).map(([key, label]) => (
                <Label key={key}>
                  <RadioGroupItem value={key} />
                  {label}
                </Label>
              ))}
            </RadioGroup>
          )}
          <div className="flex flex-wrap gap-2">
            {state.available && state.enabled && (
              <Button
                size="sm"
                disabled={busy || !draft || draft === state.preference}
                onClick={() => draft && submit(draft)}
              >
                {state.preference ? m.ai_memory_update() : m.ai_memory_save()}
              </Button>
            )}
            {state.available && (state.preference || !state.enabled) && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => submit(state.enabled ? 'pause' : 'resume')}
              >
                {state.enabled ? m.ai_memory_pause() : m.ai_memory_resume()}
              </Button>
            )}
            {state.preference && (
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                disabled={busy}
                onClick={() => setConfirm(true)}
              >
                {m.ai_memory_delete()}
              </Button>
            )}
          </div>
        </>
      )}
    </>
  )
}
