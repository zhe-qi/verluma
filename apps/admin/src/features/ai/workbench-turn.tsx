import type { AiToolTarget } from '@/components/ai-elements/tool-result-cards'
import { Button } from '@/components/ui/button'
import { getRequestErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Undo2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'

import {
  UuidSchema,
  SaveWorkbenchInputSchema,
  type SaveWorkbenchInput,
  WorkbenchProjectionSchema,
  WorkbenchReceiptSchema,
  type WorkbenchReceipt,
} from '@verluma/contract'

const previewSchema = z.strictObject({
  requestId: UuidSchema,
  definition: WorkbenchProjectionSchema,
})

const conflictSchema = SaveWorkbenchInputSchema.extend({ mode: z.literal('history') }).refine(
  ({ edits }) => !edits.some(({ op }) => op === 'removeHidden'),
)

function refreshWorkbench(client: QueryClient) {
  void client.invalidateQueries({ queryKey: orpc.dashboard.workbench.key() })
  void client.invalidateQueries({ queryKey: orpc.dashboard.workbenchHistory.key() })
}

/** 流中的预览不写入查询缓存。缺少最终事件时只核实回执，绝不重放编辑。 */
export function useWorkbenchTurn(threadKey: number) {
  const client = useQueryClient()
  const pending = useRef<string | null>(null)
  const [receipt, setReceipt] = useState<WorkbenchReceipt | null>(null)
  const [conflict, setConflict] = useState<SaveWorkbenchInput | null>(null)
  const save = useMutation({
    ...orpc.dashboard.saveWorkbench.mutationOptions(),
    retry: false,
    gcTime: 0,
    onSuccess: () => {
      if (useAiAssistantStore.getState().threadKey === threadKey) {
        refreshWorkbench(client)
      }
    },
  })
  const [checking, setChecking] = useState<string | null>(null)
  const previewing = useAiAssistantStore((s) => s.workbenchPreview !== null)
  const lookup = useQuery({
    ...orpc.dashboard.workbenchReceipt.queryOptions({ input: { requestId: checking ?? '' } }),
    enabled: Boolean(checking),
    staleTime: 0,
    gcTime: 0,
  })

  useEffect(() => {
    if (
      checking &&
      lookup.isSuccess &&
      lookup.data?.requestId === checking &&
      useAiAssistantStore.getState().threadKey === threadKey
    ) {
      setReceipt(lookup.data)
      setChecking(null)
      refreshWorkbench(client)
      void client.invalidateQueries({ queryKey: orpc.ai.listMessages.key() })
    }
  }, [checking, lookup.data, lookup.isSuccess, threadKey, client])

  return {
    previewing,
    receipt,
    conflict: conflict && {
      saving: save.isPending,
      failed: save.isError,
      save: () => {
        if (!save.isPending && useAiAssistantStore.getState().threadKey === threadKey) {
          save.mutate(conflict, {
            onSuccess: (saved) => {
              if (!saved.selected && saved.requestId === conflict.requestId) {
                setConflict(null)
                setReceipt(saved)
              }
            },
          })
        }
      },
    },
    receiveConflict(input: unknown) {
      const draft = conflictSchema.safeParse(input).data
      if (!draft) {
        return
      }
      pending.current = null
      useAiAssistantStore.setState({ workbenchPreview: null })
      setConflict(draft)
      refreshWorkbench(client)
    },
    lookupFailed: Boolean(checking && lookup.isError),
    retry: () => void lookup.refetch(),
    begin() {
      pending.current = null
      setChecking(null)
      setReceipt(null)
      setConflict(null)
      save.reset()
    },
    preview(input: unknown) {
      const value = previewSchema.safeParse(input).data
      if (!value || (pending.current && pending.current !== value.requestId)) {
        return
      }
      pending.current = value.requestId
      useAiAssistantStore.setState({ workbenchPreview: value.definition })
    },
    commit(input: unknown) {
      const value = WorkbenchReceiptSchema.safeParse(input).data
      if (!value || (pending.current && pending.current !== value.requestId)) {
        return
      }
      pending.current = null
      useAiAssistantStore.setState({ workbenchPreview: null })
      setReceipt(value)
      refreshWorkbench(client)
    },
    finish() {
      if (pending.current) {
        setChecking(pending.current)
        pending.current = null
        useAiAssistantStore.setState({ workbenchPreview: null })
      }
    },
  }
}

export function WorkbenchReceiptCard({
  receipt,
  openPage,
}: {
  readonly receipt: WorkbenchReceipt
  readonly openPage: (target: AiToolTarget) => void
}) {
  const client = useQueryClient()
  const threadKey = useAiAssistantStore((s) => s.threadKey)
  const restore = useMutation({
    ...orpc.dashboard.selectWorkbench.mutationOptions(),
    retry: false,
    onSettled: () => {
      if (useAiAssistantStore.getState().threadKey === threadKey) {
        refreshWorkbench(client)
      }
    },
  })
  const conflict = getRequestErrorStatus(restore.error) === 409

  return (
    <section
      className="space-y-2 rounded-xl border p-3 text-sm"
      aria-label={m.ai_workbench_saved()}
    >
      <p className="font-medium wrap-anywhere">{receipt.title}</p>
      {!receipt.selected && !restore.isSuccess && <p>{m.dashboard_workbench_history_saved()}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => openPage({ pathname: '/dashboard' })}>
          <ArrowUpRight />
          {m.ai_workbench_view()}
        </Button>

        <Button
          size="sm"
          variant="outline"
          disabled={restore.isPending || restore.isSuccess || conflict}
          onClick={() =>
            restore.mutate({
              versionId: receipt.selected ? receipt.sourceVersionId : receipt.versionId,
              revision: receipt.revision,
            })
          }
        >
          <Undo2 />
          {receipt.selected
            ? restore.isSuccess
              ? m.ai_workbench_restored()
              : m.ai_workbench_restore()
            : restore.isSuccess
              ? m.dashboard_workbench_current()
              : m.dashboard_workbench_select()}
        </Button>
      </div>
      {restore.isError && (
        <p role="alert" className="text-destructive text-xs">
          {conflict ? m.ai_workbench_conflict() : m.ai_workbench_failed()}
        </p>
      )}
    </section>
  )
}
