import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'

import {
  USER_IMPORT_FIELDS,
  type ImportJob,
  type UserImportIssue,
  type ConfirmImportInput,
} from '@verluma/contract'

import { CancelTask } from './cancel-task'
import { importStatus, taskPollInterval } from './constants'
import { FormatNotice, useTransferFormats } from './transfer-formats'
import { useTaskSubmitted } from './use-task-submitted'

const IMPORT_FIELD_LABELS: Record<NonNullable<UserImportIssue['field']>, () => string> = {
  name: m.transfer_field_name,
  email: m.transfer_field_email,
  username: m.transfer_field_username,
  status: m.users_col_status,
  password: m.transfer_field_password,
  departmentCode: m.transfer_field_department_code,
  roleCodes: m.transfer_field_role_codes,
}

function Issues({ id }: { id: string }) {
  const [page, setPage] = useState(1)
  const query = useQuery(orpc.imports.issues.queryOptions({ input: { id, page, pageSize: 10 } }))
  if (query.isError) {
    return (
      <Button variant="outline" onClick={() => void query.refetch()}>
        {m.common_retry()}
      </Button>
    )
  }
  if (!query.data) {
    return <p role="status">{m.common_loading()}</p>
  }
  const { items, pagination } = query.data
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium">{m.transfer_import_issues()}</h3>
      <div
        className="max-h-52 overflow-auto rounded-md border"
        tabIndex={0}
        aria-label={m.transfer_import_issues()}
      >
        <table className="w-full text-start text-sm">
          <thead className="bg-muted sticky top-0">
            <tr>
              <th scope="col" className="px-3 py-2 text-start whitespace-nowrap">
                {m.transfer_import_sheet()}
              </th>
              <th scope="col" className="px-3 py-2 text-start whitespace-nowrap">
                {m.transfer_import_row()}
              </th>
              <th scope="col" className="px-3 py-2 text-start whitespace-nowrap">
                {m.transfer_import_field()}
              </th>
              <th scope="col" className="px-3 py-2 text-start">
                {m.imports_col_error()}
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map(({ ordinal, sheet, rowNumber, field, reason, code }) => (
              <tr key={ordinal} className="border-t">
                <td className="max-w-28 truncate px-3 py-2" title={sheet}>
                  {sheet}
                </td>
                <td className="px-3 py-2 tabular-nums">{rowNumber}</td>
                <td className="px-3 py-2">{field ? IMPORT_FIELD_LABELS[field]() : '—'}</td>
                <td className="min-w-36 px-3 py-2 wrap-anywhere">{reason || code}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <Button
            size="sm"
            variant="outline"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            {m.ui_pagination_previous()}
          </Button>
          <span className="tabular-nums">
            {m.list_pagination_page_position({ page, totalPages: pagination.totalPages })}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={page >= pagination.totalPages}
            onClick={() => setPage(page + 1)}
          >
            {m.ui_pagination_next()}
          </Button>
        </div>
      )}
    </section>
  )
}

function ReviewSummary({ job }: { job: ImportJob }) {
  const { stage, totalRows, validatedRows, failedRows } = job
  return (
    <section className="min-w-0 space-y-2 border-t pt-3 text-sm">
      <h3 className="truncate font-medium" title={job.originalFilename}>
        {job.originalFilename}
      </h3>
      <div role="status" className="space-y-1 tabular-nums">
        <p>{importStatus(job)}</p>
        {stage === 'preflight' && (
          <p className="text-muted-foreground">{m.transfer_preflight_hint()}</p>
        )}
        {totalRows !== null && validatedRows !== null && (
          <p>
            {m.transfer_import_preview({
              total: totalRows,
              passed: validatedRows,
              failed: totalRows - validatedRows,
            })}
          </p>
        )}
        {stage === 'confirmation' && job.deadlineAt && (
          <p>{m.transfer_confirm_by({ time: formatDateTime(job.deadlineAt) })}</p>
        )}
        {job.successRows !== null && stage !== 'confirmation' && stage !== 'preflight' && (
          <p>{m.transfer_written({ count: job.successRows, processed: job.checkpoint })}</p>
        )}
      </div>
      {stage === 'confirmation' && job.columnOrder && (
        <section className="space-y-2 rounded-md border p-3">
          <h4 className="font-medium">{m.transfer_import_columns()}</h4>
          <ul className="grid gap-1 sm:grid-cols-2">
            {job.columnOrder.map((column, index) => (
              <li key={column} className="flex items-center gap-2">
                <span className="bg-muted rounded px-2 font-mono">
                  {String.fromCharCode(65 + column)}
                </span>
                {IMPORT_FIELD_LABELS[USER_IMPORT_FIELDS[index]!]()}
              </li>
            ))}
          </ul>
        </section>
      )}
      {job.validationId && stage !== 'cancelled' && validatedRows === 0 && (
        <p className="text-destructive">{m.transfer_import_no_rows()}</p>
      )}
      {job.errorMessage && (
        <p role="alert" className="text-destructive wrap-anywhere">
          {job.errorMessage}
        </p>
      )}
      {job.reportStatus === 'failed' && stage !== 'cancelled' && (
        <p role="alert" className="text-destructive">
          {m.transfer_report_failed()}
        </p>
      )}
      {job.validationId &&
        ((failedRows ?? 0) > 0 ||
          (validatedRows !== null && totalRows !== null && validatedRows < totalRows)) && (
          <>
            <p className="text-muted-foreground text-xs">{m.transfer_import_partial_hint()}</p>
            <Issues id={job.id} />
          </>
        )}
    </section>
  )
}

export function ImportReview({
  id,
  close,
  downloadReport,
}: {
  id: string
  close: () => void
  downloadReport?: ReactNode
}) {
  const submitted = useTaskSubmitted('imports')
  const availability = useTransferFormats('imports')
  const userId = useAuthStore((state) => state.auth.user?.id)
  const query = useQuery({
    ...orpc.imports.getById.queryOptions({ input: { id } }),
    refetchInterval: ({ state: { data } }) => taskPollInterval(data && [data], 2000),
    staleTime: 0,
  })
  const confirm = useMutation({
    mutationFn: (input: ConfirmImportInput) => orpcClient.imports.confirm(input),
    onSuccess: () => {
      submitted()
      close()
    },
    onError: (error) => {
      applyServerError(error)
      void availability.refresh()
      void query.refetch()
    },
  })
  if (query.isError) {
    return (
      <>
        <p role="alert">{m.detail_load_failed()}</p>
        <Button variant="outline" onClick={() => void query.refetch()}>
          {m.common_retry()}
        </Button>
      </>
    )
  }
  const job = query.data
  if (!job) {
    return <p role="status">{m.common_loading()}</p>
  }
  const supported = availability.formats.some((format) =>
    job.originalFilename.toLowerCase().endsWith('.' + format),
  )
  const mine = userId === job.ownerId
  const { validationId, validatedRows } = job
  return (
    <>
      <ReviewSummary job={job} />
      <DialogFooter className="flex-wrap">
        {job.errorResourceId && job.reportStatus === 'succeeded' && downloadReport}
        {mine && job.stage !== 'done' && job.stage !== 'cancelled' && (
          <Can permission="import:create">
            <CancelTask kind="imports" id={id} disabled={confirm.isPending} close={close} />
          </Can>
        )}
        <Button disabled={confirm.isPending} variant="outline" onClick={close}>
          {m.common_close()}
        </Button>
        {mine &&
          job.stage === 'confirmation' &&
          validationId &&
          validatedRows !== null &&
          validatedRows > 0 && (
            <Can permission={['import:create', 'user:write']} mode="all">
              <FormatNotice availability={availability} blocked={!supported} />
              <Button
                disabled={!supported || query.isFetching || confirm.isPending}
                onClick={() => confirm.mutate({ id, validationId, confirmedRows: validatedRows })}
              >
                {validatedRows === job.totalRows
                  ? m.imports_confirm()
                  : m.transfer_import_only_passed({ count: validatedRows })}
              </Button>
            </Can>
          )}
      </DialogFooter>
    </>
  )
}
