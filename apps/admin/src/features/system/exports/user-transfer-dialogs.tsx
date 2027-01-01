import { approvalsInstalled } from '@/app/modules/approvals.gen'
import { installed as departmentsInstalled } from '@/app/modules/departments.gen'
import { Can, canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type {
  UserTransferDialogsProps,
  UsersExportSelection,
} from '@/features/system/users/transfer-types'
import { applyServerError, isTransientRequestError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { uploadPresignedFile } from '@/lib/presigned-upload'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download } from 'lucide-react'
import { Fragment, useEffect, useId, useState } from 'react'
import { toast } from 'sonner'

import {
  USER_EXPORT_COLUMNS,
  type CreateUsersExportInput,
  type ExportFileFormat,
  type UserExportColumn,
} from '@verluma/contract'

import { EXPORT_FORMAT_BADGES } from './constants'
import { FileDropzone } from './file-dropzone'
import { ImportReview } from './import-review'
import { FormatNotice, useExportFormat, useTransferFormats } from './transfer-formats'
import { useTaskSubmitted } from './use-task-submitted'

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export const USER_EXPORT_COLUMN_LABELS: Record<UserExportColumn, () => string> = {
  name: m.transfer_field_name,
  email: m.transfer_field_email,
  username: m.transfer_field_username,
  status: m.users_col_status,
  createdAt: m.users_col_created,
}

function downloadTemplate(template: { filename: string; mimeType: string; contentBase64: string }) {
  const url = URL.createObjectURL(
    new Blob(
      [Uint8Array.from(atob(template.contentBase64), (character) => character.charCodeAt(0))],
      {
        type: template.mimeType,
      },
    ),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = template.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

function UserImportDialog({ close }: { close: () => void }) {
  const availability = useTransferFormats('imports')
  const { formats } = availability
  const [files, setFiles] = useState<File[]>([])
  const file = files.length === 1 ? files[0] : undefined
  const client = useQueryClient()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, 'import:read')
  const template = useMutation({
    mutationFn: (format: ExportFileFormat) =>
      orpcClient.imports.downloadTemplate({ jobType: 'users', format }),
    onSuccess: downloadTemplate,
    onError: (error) => {
      void availability.refresh()
      applyServerError(error)
    },
  })
  const [upload, setUpload] = useState<AbortController | null>(null)
  useEffect(() => () => upload?.abort(), [upload])
  const preflight = useMutation({
    mutationFn: async ({ file, signal }: { file: File; signal: AbortSignal }) => {
      const mimeType = file.name.toLowerCase().endsWith('.xlsx') ? XLSX_MIME_TYPE : 'text/csv'
      const signed = await orpcClient.imports.presignUpload(
        {
          jobType: 'users',
          filename: file.name,
          mimeType,
          sizeBytes: file.size,
        },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) },
      )
      await uploadPresignedFile(file, signed, () => m.imports_upload_failed(), signal)
      signal.throwIfAborted()
      // 预检一经提交，关闭窗口不再中断请求，避免将已受理的任务误报为取消。
      setUpload(null)
      const source = {
        jobType: 'users' as const,
        sourceObjectKey: signed.objectKey,
        originalFilename: file.name,
      }
      const confirmation = AbortSignal.timeout(60_000)
      try {
        return await orpcClient.imports.preflight(source, { signal: confirmation })
      } catch (error) {
        if (confirmation.aborted || isTransientRequestError(error)) {
          throw new Error(m.upload_check_result(), { cause: error })
        }
        throw error
      } finally {
        void client.invalidateQueries({ queryKey: orpc.imports.list.key() })
      }
    },
    onError: (error) => {
      void availability.refresh()
      if (error.name === 'AbortError') {
        setFiles([])
      } else if (error.name === 'TimeoutError') {
        toast.error(m.upload_timed_out())
      } else {
        applyServerError(error)
      }
    },
    onSettled: () => setUpload(null),
  })
  const busy = preflight.isPending
  const fileError =
    files.length > 1 ? m.transfer_import_one_file() : getUserImportFileError(file, formats)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          upload?.abort()
          close()
        }
      }}
    >
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{m.users_batch_import()}</DialogTitle>
          <DialogDescription>{m.transfer_import_description()}</DialogDescription>
        </DialogHeader>

        {preflight.data ? (
          <ImportReview id={preflight.data.id} close={close} />
        ) : (
          <>
            <section className="space-y-2">
              <h3 className="text-sm font-medium">{m.transfer_import_template()}</h3>
              <p className="text-muted-foreground text-sm">{m.transfer_import_required()}</p>
              <p className="text-muted-foreground text-sm">
                {departmentsInstalled
                  ? m.transfer_import_department()
                  : m.transfer_import_department_disabled()}{' '}
                {m.transfer_import_roles()}
              </p>
              <FormatNotice availability={availability} />
              {formats.includes('xlsx') && (
                <p className="text-muted-foreground text-sm">{m.transfer_import_limits()}</p>
              )}
              {formats.includes('csv') && (
                <p className="text-muted-foreground text-sm">{m.transfer_import_limits_csv()}</p>
              )}
              <div className="flex flex-wrap gap-2">
                {formats.includes('xlsx') && (
                  <Button disabled={template.isPending} onClick={() => template.mutate('xlsx')}>
                    <Download />
                    {m.imports_download_xlsx()}
                  </Button>
                )}
                {formats.includes('csv') && (
                  <Button
                    variant="outline"
                    disabled={template.isPending}
                    onClick={() => template.mutate('csv')}
                  >
                    {m.imports_download_csv()}
                  </Button>
                )}
              </div>
            </section>

            <section className="space-y-2 border-t pt-4">
              <h3 className="text-sm font-medium">{m.imports_field_file()}</h3>
              <FileDropzone
                accept={formats.map((value) => '.' + value).join(',')}
                file={file}
                disabled={busy || !canRead || !formats.length}
                pending={busy}
                errorId={fileError ? 'users-import-file-error' : undefined}
                onFilesChange={(nextFiles) => {
                  if (busy || !canRead || !formats.length) {
                    return
                  }
                  setFiles(nextFiles)
                  preflight.reset()
                  const nextFile = nextFiles[0]
                  if (nextFiles.length === 1 && !getUserImportFileError(nextFile, formats)) {
                    const controller = new AbortController()
                    setUpload(controller)
                    preflight.mutate({ file: nextFile, signal: controller.signal })
                  }
                }}
              />
              {fileError ? (
                <p id="users-import-file-error" role="alert" className="text-destructive text-sm">
                  {fileError}
                </p>
              ) : null}
              {!canRead && (
                <p role="alert" className="text-destructive text-sm">
                  {m.transfer_need_read()}
                </p>
              )}
              {busy && !upload && (
                <p role="status" className="text-muted-foreground text-sm">
                  {m.upload_confirming()}
                </p>
              )}
              {preflight.isError && preflight.error.name !== 'AbortError' ? (
                <p role="alert" className="text-destructive text-sm">
                  {m.transfer_import_validation_failed()}
                </p>
              ) : null}
            </section>

            <DialogFooter>
              <Button variant="outline" onClick={() => (upload ? upload.abort() : close())}>
                {upload ? m.upload_cancel() : busy ? m.common_close() : m.common_cancel()}
              </Button>
              <Button disabled>{m.imports_confirm()}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function getUserImportFileError(file: File | undefined, formats: readonly ExportFileFormat[]) {
  if (!file) {
    return null
  }
  if (file.size === 0) {
    return m.common_file_empty()
  }
  return !formats.length || formats.some((format) => file.name.toLowerCase().endsWith('.' + format))
    ? null
    : m.transfer_import_format_error({ formats: formats.join(' / ').toUpperCase() })
}

export function UsersExportFilters({
  filters,
  departmentLabel,
  onlyApplied = false,
}: {
  filters: CreateUsersExportInput['filters']
  departmentLabel?: string
  onlyApplied?: boolean
}) {
  const entries = [
    {
      id: 'keyword',
      label: m.transfer_keyword(),
      value: filters.keyword,
      fallback: m.transfer_all_keywords(),
    },
    {
      id: 'status',
      label: m.users_col_status(),
      value:
        filters.status &&
        (filters.status === 'active' ? m.transfer_active() : m.transfer_disabled()),
      fallback: m.users_all_status(),
    },
    {
      id: 'department',
      label: m.users_department_label(),
      value: filters.departmentId && (departmentLabel || filters.departmentId),
      fallback: m.users_all_departments(),
    },
  ]
  return (
    <dl
      className={
        onlyApplied
          ? 'border-border/70 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t pt-2.5 text-xs'
          : 'grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm'
      }
    >
      {entries
        .filter(({ value }) => !onlyApplied || value)
        .map(({ id, label, value, fallback }) => (
          <Fragment key={id}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 wrap-break-word">{value || fallback}</dd>
          </Fragment>
        ))}
    </dl>
  )
}

function UserExportDialog({
  selection,
  close,
}: {
  selection: UsersExportSelection
  close: () => void
}) {
  const availability = useExportFormat()
  const { format, formats, setSelection } = availability
  const formatGroup = useId()
  const columnsLabel = useId()
  const { filters, departmentLabel } = selection
  const defaultColumns = USER_EXPORT_COLUMNS.filter((field) =>
    // 用户标识列同时显示姓名、登录账号与邮箱。
    selection.visibleColumns.includes(field === 'email' || field === 'username' ? 'name' : field),
  )
  const [columns, setColumns] = useState(defaultColumns)
  const usesDisplayedColumns =
    columns.length === defaultColumns.length &&
    columns.every((column, index) => column === defaultColumns[index])
  const matchCount = useQuery({
    ...orpc.users.list.queryOptions({ input: { ...filters, page: 1, pageSize: 1 } }),
    select: ({ pagination }) => pagination.total,
    staleTime: 0,
  })
  const submitted = useTaskSubmitted('exports')
  const mutation = useMutation({
    mutationFn: (input: CreateUsersExportInput) => orpcClient.exports.createUsers(input),
    onSuccess: () => {
      submitted()
      close()
    },
    onError: (error) => {
      void availability.refresh()
      applyServerError(error)
    },
  })
  const anyFilter = Boolean(filters.keyword?.trim() || filters.status || filters.departmentId)
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, 'export:read')
  const canStart =
    canUseOptionalAction(user, 'approval:start') && canUseOptionalAction(user, 'approval:read')
  const checkApproval = canRead && !anyFilter && approvalsInstalled && !canStart
  const policy = useQuery({
    ...orpc.exports.list.queryOptions({
      input: { jobType: 'users', onlyMine: true, page: 1, pageSize: 1 },
    }),
    enabled: checkApproval,
    staleTime: 0,
    retry: false,
  })
  const blocked =
    !canRead ||
    (checkApproval &&
      (policy.isFetching || policy.isError || policy.data?.fullUsersApprovalRequired !== false))

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) {
          close()
        }
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] gap-4 overflow-x-hidden overflow-y-auto p-5 sm:max-w-md"
        showCloseButton={!mutation.isPending}
      >
        <DialogHeader className="pe-8">
          <DialogTitle className="text-lg leading-snug font-semibold">
            {m.transfer_export_title()}
          </DialogTitle>
        </DialogHeader>

        <div className="min-w-0 space-y-2">
          <div role="status" className="space-y-0.5">
            <p className="text-sm leading-5 font-medium tabular-nums">
              {matchCount.data !== undefined
                ? m.transfer_export_estimated_count({
                    count: matchCount.data.toLocaleString(getLocale()),
                  })
                : matchCount.isLoading
                  ? m.transfer_export_count_loading()
                  : m.transfer_export_count_unavailable()}
            </p>
            <DialogDescription className="text-xs">
              {anyFilter ? m.transfer_export_filtered() : m.transfer_export_scope_all()}
            </DialogDescription>
            <p className="text-muted-foreground pt-1 text-xs">
              {m.transfer_export_count_hint()} {!anyFilter && m.transfer_export_approval_hint()}
            </p>
          </div>
          {anyFilter && (
            <UsersExportFilters filters={filters} departmentLabel={departmentLabel} onlyApplied />
          )}
        </div>

        {!canRead && (
          <p role="alert" className="text-destructive text-sm">
            {m.transfer_export_need_read()}
          </p>
        )}
        {checkApproval &&
          !policy.isFetching &&
          (policy.isError || policy.data?.fullUsersApprovalRequired === undefined ? (
            <div role="alert" className="flex items-center gap-2 text-sm">
              {m.transfer_export_check_failed()}
              <Button variant="outline" onClick={() => void policy.refetch()}>
                {m.common_retry()}
              </Button>
            </div>
          ) : (
            policy.data.fullUsersApprovalRequired && (
              <p role="alert" className="text-destructive text-sm">
                {m.transfer_export_need_approval()}
              </p>
            )
          ))}

        <fieldset aria-labelledby={columnsLabel} className="min-w-0 space-y-2">
          <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 id={columnsLabel} className="text-sm font-medium">
              {m.transfer_export_columns()}
            </h3>
            {usesDisplayedColumns ? (
              <p className="text-muted-foreground text-xs">
                {m.transfer_export_display_columns_hint()}
              </p>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={mutation.isPending}
                onClick={() => setColumns(defaultColumns)}
              >
                {m.transfer_export_restore_display_columns()}
              </Button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
            {USER_EXPORT_COLUMNS.map((field) => (
              <label
                key={field}
                className="hover:bg-muted/70 flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm"
              >
                <Checkbox
                  checked={columns.includes(field)}
                  disabled={mutation.isPending}
                  onCheckedChange={(checked) =>
                    setColumns((current) =>
                      checked
                        ? USER_EXPORT_COLUMNS.filter(
                            (value) => value === field || current.includes(value),
                          )
                        : current.filter((value) => value !== field),
                    )
                  }
                />
                {USER_EXPORT_COLUMN_LABELS[field]()}
              </label>
            ))}
          </div>
          {columns.length === 0 && (
            <p role="alert" className="text-destructive text-sm">
              {m.transfer_export_select_one()}
            </p>
          )}
        </fieldset>

        <FormatNotice availability={availability} />
        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-x-3 border-t pt-3 sm:justify-between">
          <fieldset className="flex items-center gap-2">
            <legend className="sr-only">{m.exports_col_format()}</legend>
            <span className="text-muted-foreground text-xs font-medium" aria-hidden>
              {m.exports_col_format()}
            </span>
            <div className="bg-muted flex rounded-md p-0.5">
              {formats.map((value) => (
                <label key={value} className="cursor-pointer">
                  <input
                    type="radio"
                    name={formatGroup}
                    value={value}
                    className="peer sr-only"
                    checked={format === value}
                    disabled={mutation.isPending}
                    onChange={() => setSelection(value)}
                  />
                  <span className="text-muted-foreground peer-checked:bg-background peer-checked:text-foreground peer-focus-visible:ring-ring flex h-7 items-center rounded-sm px-2.5 text-xs font-medium peer-checked:shadow-xs peer-focus-visible:ring-2 peer-disabled:opacity-50">
                    {EXPORT_FORMAT_BADGES[value]()}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="ms-auto flex gap-2">
            <Button variant="outline" disabled={mutation.isPending} onClick={close}>
              {m.common_cancel()}
            </Button>
            <Button
              disabled={
                !format || blocked || !columns.length || matchCount.isLoading || mutation.isPending
              }
              onClick={() => {
                if (format) {
                  setSelection(format)
                  mutation.mutate({ filters, columns, format })
                }
              }}
            >
              {m.transfer_export_submit()}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function UserTransferDialogs({
  importing,
  exportSelection,
  closeImport,
  closeExport,
}: UserTransferDialogsProps) {
  return (
    <>
      {importing && (
        <Can permission={['import:create', 'user:write']} mode="all">
          <UserImportDialog close={closeImport} />
        </Can>
      )}
      {exportSelection && (
        <Can permission="export:create">
          <UserExportDialog selection={exportSelection} close={closeExport} />
        </Can>
      )}
    </>
  )
}
