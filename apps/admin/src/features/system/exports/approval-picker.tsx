import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import { EXPORT_FORMAT_BADGES } from './constants'
import { USER_EXPORT_COLUMN_LABELS } from './user-transfer-dialogs'

interface PickerProps {
  value: string
  onChange: (id: string) => void
  disabled: boolean
}

export function ExportApprovalPicker(props: PickerProps) {
  return (
    <Can
      permission={['export:read', 'export:create', 'user:read']}
      mode="all"
      fallback={<p role="alert">{m.auth_missing_permission()}</p>}
    >
      <PendingExports {...props} />
    </Can>
  )
}

function PendingExports({ value, onChange, disabled }: PickerProps) {
  const userId = useAuthStore((state) => state.auth.user?.id)
  const [page, setPage] = useState(1)
  const query = useQuery({
    ...orpc.exports.list.queryOptions({
      input: {
        jobType: 'users',
        stage: 'approval',
        status: 'pending',
        onlyMine: true,
        availableForApproval: true,
        page,
        pageSize: 5,
      },
    }),
    staleTime: 0,
  })
  if (query.isError) {
    return (
      <Button type="button" onClick={() => void query.refetch()}>
        {m.common_retry()}
      </Button>
    )
  }
  if (!query.data) {
    return <p role="status">{m.common_loading()}</p>
  }
  const { items, pagination } = query.data
  const available = items.filter(
    (job) =>
      job.stage === 'approval' &&
      job.status === 'pending' &&
      job.ownerId === userId &&
      job.jobType === 'users',
  )
  const turn = (to: number) => {
    onChange('')
    setPage(to)
  }
  return (
    <fieldset className="min-w-0 space-y-2" disabled={disabled}>
      <legend className="pb-1 text-sm font-medium">{m.transfer_pick_export()}</legend>
      {available.length === 0 && (
        <p className="text-muted-foreground text-sm">{m.transfer_no_export()}</p>
      )}
      {available.length > 0 && (
        <RadioGroup
          aria-label={m.transfer_pick_export()}
          required
          disabled={disabled}
          name="exportJob"
          value={value}
          onValueChange={onChange}
        >
          {available.map((job) => (
            <label
              key={job.id}
              className="hover:bg-muted/60 has-checked:border-primary flex cursor-pointer items-start gap-2 rounded-md border p-2"
            >
              <RadioGroupItem className="mt-1" value={job.id} />
              <span className="min-w-0 space-y-1 text-sm tabular-nums">
                <span className="block">
                  {formatDateTime(job.createdAt)} · {EXPORT_FORMAT_BADGES[job.format]()} ·{' '}
                  {m.export_row_count({ count: job.rowCount ?? 0 })}
                </span>
                {job.columns && (
                  <span className="block text-xs">
                    {job.columns.map((column) => USER_EXPORT_COLUMN_LABELS[column]()).join(' / ')}
                  </span>
                )}
                <span className="text-muted-foreground block font-mono text-xs wrap-anywhere">
                  {job.id}
                </span>
              </span>
            </label>
          ))}
        </RadioGroup>
      )}
      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs tabular-nums">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={page <= 1}
            onClick={() => turn(page - 1)}
          >
            {m.ui_pagination_previous()}
          </Button>
          {m.list_pagination_page_position({ page, totalPages: pagination.totalPages })}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={page >= pagination.totalPages}
            onClick={() => turn(page + 1)}
          >
            {m.ui_pagination_next()}
          </Button>
        </div>
      )}
    </fieldset>
  )
}
