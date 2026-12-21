import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ExportApprovalPicker } from '@/config/exports.gen'
import { InboxList } from '@/features/system/notifications/inbox-list'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { toast } from 'sonner'

import { StartApprovalSchema } from '@verluma/contract'

import { approvalBusinessLabel, type DefinitionSummary } from './presentation'
import { APPROVAL_PAGE_SIZE, invalidateApprovalInstances, nextApprovalCursor } from './queries'

export function StartApprovalDialog({
  onClose,
  onStarted,
}: {
  onClose: () => void
  onStarted: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const id = useId()
  const [keyword, setKeyword] = useState('')
  const [definition, setDefinition] = useState<DefinitionSummary | null>(null)
  const [businessId, setBusinessId] = useState('')
  const isExport = definition?.businessType === 'export.users.full'
  const list = useInfiniteQuery({
    ...orpc.approvals.listPublished.infiniteOptions({
      input: (cursor: string | null) => ({
        cursor: cursor ?? undefined,
        limit: APPROVAL_PAGE_SIZE,
        keyword: keyword.trim() || undefined,
      }),
      initialPageParam: null,
      getNextPageParam: nextApprovalCursor,
    }),
    enabled: !definition,
  })
  const start = useMutation({
    mutationFn: (input: ReturnType<typeof StartApprovalSchema.parse>) =>
      orpcClient.approvals.start(input),
    onSuccess: ({ id: instanceId }) => {
      invalidateApprovalInstances(queryClient)
      toast.success(m.approvals_start_success())
      onStarted(instanceId)
    },
    onError: (error) => applyServerError(error),
  })
  const input = StartApprovalSchema.safeParse({
    definitionId: definition?.id,
    businessId,
  })

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !start.isPending) {
          onClose()
        }
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader className="min-w-0 pe-8">
          <DialogTitle className="wrap-anywhere">
            {definition ? definition.name : m.approvals_start_heading()}
          </DialogTitle>
        </DialogHeader>
        {definition ? (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (input.success && !start.isPending) {
                start.mutate(input.data)
              }
            }}
          >
            <p className="text-muted-foreground text-sm">
              {approvalBusinessLabel(definition.businessType)}
            </p>
            {isExport ? (
              <ExportApprovalPicker
                value={businessId}
                onChange={setBusinessId}
                disabled={start.isPending}
              />
            ) : (
              <div className="space-y-2">
                <Label htmlFor={id}>{m.approvals_business_id()}</Label>
                <Input
                  id={id}
                  value={businessId}
                  onChange={(event) => setBusinessId(event.target.value)}
                  placeholder={
                    definition.businessType === 'notice.publish'
                      ? m.approvals_notice_draft_id()
                      : undefined
                  }
                  maxLength={200}
                  required
                />
              </div>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={start.isPending}
                onClick={() => setDefinition(null)}
              >
                {m.approvals_start_heading()}
              </Button>
              <Button type="submit" disabled={!input.success || start.isPending}>
                {m.approvals_start_confirm()}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <>
            <TableSearchInput
              value={keyword}
              onChange={setKeyword}
              placeholder={m.approvals_search_definitions()}
              className="sm:w-full"
            />
            <InboxList
              active
              query={list}
              emptyLabel={m.approvals_start_unavailable()}
              estimatedRowHeight={52}
              renderItem={(item) => (
                <button
                  type="button"
                  className="hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-ring flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-start text-sm focus-visible:outline-2 focus-visible:-outline-offset-2"
                  onClick={() => {
                    setBusinessId('')
                    setDefinition(item)
                  }}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{item.name}</span>
                    <span className="text-muted-foreground block truncate text-xs">
                      {approvalBusinessLabel(item.businessType)}
                    </span>
                  </span>
                  {item.publishedVersion !== null && (
                    <Badge variant="outline">
                      {m.approvals_published_version({ version: item.publishedVersion })}
                    </Badge>
                  )}
                </button>
              )}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
