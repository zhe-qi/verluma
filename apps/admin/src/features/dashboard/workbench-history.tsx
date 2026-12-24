import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { Check, History, Pin } from 'lucide-react'
import { useState } from 'react'

import type { WorkbenchView } from '@verluma/contract'

const pageSize = 20

export function WorkbenchHistory({
  current,
  preview,
}: {
  current: WorkbenchView
  preview: (id: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState(1)
  const query = useQuery({
    ...orpc.dashboard.workbenchHistory.queryOptions({ input: { page, pageSize } }),
    enabled: open,
    staleTime: 0,
  })
  const versions = query.data?.items ?? []
  const items = [null, ...versions]
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <History />
        {m.dashboard_workbench_history()}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{m.dashboard_workbench_history()}</DialogTitle>
          </DialogHeader>
          <div className="divide-y overflow-y-auto overscroll-contain">
            {items.map((item) => {
              const id = item?.versionId ?? null
              const active = id === current.versionId
              const source = versions.find((row) => row.versionId === item?.sourceVersionId)
              return (
                <div
                  key={id ?? 'preset'}
                  className="flex flex-wrap items-center justify-between gap-2 py-3 first:pt-0"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 font-medium wrap-anywhere">
                      {!item && <Pin className="size-3.5" />}
                      {item?.title ?? m.dashboard_workbench_preset()}
                    </div>
                    {item && (
                      <p className="text-muted-foreground text-xs">
                        {formatDateTime(item.createdAt)} ·{' '}
                        {item.sourceVersionId && !source
                          ? m.dashboard_workbench_source_other()
                          : m.dashboard_workbench_source({
                              title: source?.title ?? m.dashboard_workbench_preset(),
                            })}
                      </p>
                    )}
                  </div>
                  {active ? (
                    <span className="text-primary flex items-center gap-1 text-xs">
                      <Check className="size-3.5" />
                      {m.dashboard_workbench_current()}
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setOpen(false)
                        preview(id)
                      }}
                    >
                      {m.dashboard_workbench_preview()}
                    </Button>
                  )}
                </div>
              )
            })}
            {query.isPending && (
              <p role="status" className="py-4 text-center">
                {m.common_loading()}
              </p>
            )}
            {query.isError && (
              <Button variant="outline" onClick={() => void query.refetch()}>
                {m.dashboard_retry()}
              </Button>
            )}
          </div>
          {(page > 1 || (query.data?.total ?? 0) > pageSize) && (
            <div className="flex items-center justify-end gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={page === 1}
                onClick={() => setPage(page - 1)}
              >
                {m.dashboard_workbench_previous()}
              </Button>
              <span className="text-xs tabular-nums">{page}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={page * pageSize >= (query.data?.total ?? 0)}
                onClick={() => setPage(page + 1)}
              >
                {m.dashboard_workbench_next()}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
