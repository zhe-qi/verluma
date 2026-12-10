import { Can, evaluateUserPermission } from '@/components/can'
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
import { installed as departmentsInstalled } from '@/config/departments.gen'
import type {
  UserTransferDialogsProps,
  UsersExportSelection,
} from '@/features/system/users/transfer-types'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { uploadPresignedFile } from '@/lib/presigned-upload'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Download } from 'lucide-react'
import { Fragment, useId, useState } from 'react'
import { toast } from 'sonner'

import {
  EXPORT_DATASET_LIMIT,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  USER_EXPORT_COLUMNS,
  type CreateUsersExportInput,
  type ExportFileFormat,
  type UserExportColumn,
  type UserImportIssue,
} from '@verluma/contract'

import { EXPORT_FORMAT_BADGES } from './constants'
import { FileDropzone } from './file-dropzone'

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

export const USER_EXPORT_COLUMN_LABELS: Record<UserExportColumn, () => string> = {
  name: m.transfer_field_name,
  email: m.transfer_field_email,
  username: m.transfer_field_username,
  status: m.users_col_status,
  createdAt: m.users_col_created,
}

const IMPORT_FIELD_LABELS: Record<UserImportIssue['field'], () => string> = {
  name: m.transfer_field_name,
  email: m.transfer_field_email,
  username: m.transfer_field_username,
  status: m.users_col_status,
  password: m.transfer_field_password,
  departmentCode: m.transfer_field_department_code,
  roleCodes: m.transfer_field_role_codes,
}

export function UserExportButton({ onClick }: { onClick: () => void }) {
  return (
    <Can permission="export:create">
      <Button variant="outline" size="lg" onClick={onClick}>
        <Download className="size-4" />
        {m.transfer_export_button()}
      </Button>
    </Can>
  )
}

function useTaskSubmitted(tab: 'exports' | 'imports') {
  const client = useQueryClient()
  const navigate = useNavigate()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, tab === 'imports' ? 'import:read' : 'export:read')
  return () => {
    const jobs = tab === 'imports' ? orpc.imports : orpc.exports
    void client.invalidateQueries({ queryKey: jobs.list.key() })
    toast.success(tab === 'imports' ? m.imports_toast_submitted() : m.exports_toast_submitted(), {
      action: canRead
        ? {
            label: m.transfer_view_tasks(),
            onClick: () => void navigate({ to: '/system/exports', search: { tab } }),
          }
        : undefined,
    })
  }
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
  const [files, setFiles] = useState<File[]>([])
  const file = files.length === 1 ? files[0] : undefined
  const submitted = useTaskSubmitted('imports')
  const template = useMutation({
    mutationFn: (format: ExportFileFormat) =>
      orpcClient.imports.downloadTemplate({ jobType: 'users', format }),
    onSuccess: downloadTemplate,
    onError: (error) => applyServerError(error),
  })
  const validation = useMutation({
    mutationFn: async (file: File) => {
      const mimeType = file.name.toLowerCase().endsWith('.xlsx') ? XLSX_MIME_TYPE : 'text/csv'
      const signed = await orpcClient.imports.presignUpload({
        jobType: 'users',
        filename: file.name,
        mimeType,
        sizeBytes: file.size,
      })
      await uploadPresignedFile(file, signed, () => m.imports_upload_failed())
      const source = {
        jobType: 'users' as const,
        sourceObjectKey: signed.objectKey,
        originalFilename: file.name,
      }
      return { source, preview: await orpcClient.imports.validateSource(source) }
    },
    onError: (error) => applyServerError(error),
  })
  const confirm = useMutation({
    mutationFn: ({ source, preview }: NonNullable<typeof validation.data>) =>
      orpcClient.imports.create({
        ...source,
        validationId: preview.validationId,
        confirmedRows: preview.validatedRows,
      }),
    onSuccess: () => {
      submitted()
      close()
    },
    onError: (error) => applyServerError(error),
  })
  const result = validation.data
  const preview = result?.preview
  const busy = validation.isPending || confirm.isPending
  const fileError = files.length > 1 ? m.transfer_import_one_file() : getUserImportFileError(file)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          close()
        }
      }}
    >
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{m.users_batch_import()}</DialogTitle>
          <DialogDescription>{m.transfer_import_description()}</DialogDescription>
        </DialogHeader>

        <section className="space-y-2">
          <h3 className="text-sm font-medium">{m.transfer_import_template()}</h3>
          <p className="text-muted-foreground text-sm">{m.transfer_import_required()}</p>
          <p className="text-muted-foreground text-sm">
            {departmentsInstalled
              ? m.transfer_import_department()
              : m.transfer_import_department_disabled()}{' '}
            {m.transfer_import_roles()}
          </p>
          <p className="text-muted-foreground text-sm">
            {m.transfer_import_limits({ rows: IMPORT_MAX_ROWS })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={template.isPending} onClick={() => template.mutate('xlsx')}>
              <Download />
              {m.imports_download_xlsx()}
            </Button>
            <Button
              variant="outline"
              disabled={template.isPending}
              onClick={() => template.mutate('csv')}
            >
              {m.imports_download_csv()}
            </Button>
          </div>
        </section>

        <section className="space-y-2 border-t pt-4">
          <h3 className="text-sm font-medium">{m.imports_field_file()}</h3>
          <FileDropzone
            accept=".xlsx,.csv"
            file={file}
            disabled={busy}
            pending={validation.isPending}
            errorId={fileError ? 'users-import-file-error' : undefined}
            onFilesChange={(nextFiles) => {
              if (busy) {
                return
              }
              setFiles(nextFiles)
              validation.reset()
              const nextFile = nextFiles[0]
              if (nextFiles.length === 1 && !getUserImportFileError(nextFile)) {
                validation.mutate(nextFile)
              }
            }}
          />
          {fileError ? (
            <p id="users-import-file-error" role="alert" className="text-destructive text-sm">
              {fileError}
            </p>
          ) : null}
          {validation.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {m.transfer_import_validation_failed()}
            </p>
          ) : null}
        </section>

        {preview && (
          <section className="space-y-2 border-t pt-4">
            <h3 className="text-sm font-medium">{m.transfer_import_review()}</h3>
            <p role="status" className="text-sm tabular-nums">
              {m.transfer_import_preview({
                total: preview.totalRows,
                passed: preview.validatedRows,
                failed: preview.issues.length,
              })}
            </p>
            {preview.validatedRows === 0 && (
              <p className="text-destructive text-sm">{m.transfer_import_no_rows()}</p>
            )}
            {preview.issues.length > 0 && (
              <>
                {preview.validatedRows > 0 && (
                  <p className="text-muted-foreground text-sm">
                    {m.transfer_import_partial_hint()}
                  </p>
                )}
                <div
                  className="max-h-48 overflow-auto rounded-md border"
                  tabIndex={0}
                  aria-label={m.transfer_import_issues()}
                >
                  <table className="w-full text-start text-sm">
                    <thead className="bg-muted sticky top-0">
                      <tr>
                        <th scope="col" className="px-3 py-2 text-start">
                          {m.transfer_import_row()}
                        </th>
                        <th scope="col" className="px-3 py-2 text-start">
                          {m.transfer_import_field()}
                        </th>
                        <th scope="col" className="px-3 py-2 text-start">
                          {m.imports_col_error()}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.issues.map(({ rowNumber, field, reason }) => (
                        <tr key={rowNumber} className="border-t">
                          <td className="px-3 py-2 tabular-nums">{rowNumber}</td>
                          <td className="px-3 py-2">{IMPORT_FIELD_LABELS[field]()}</td>
                          <td className="px-3 py-2">{reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {m.common_cancel()}
          </Button>
          <Button
            disabled={!preview?.validatedRows || busy}
            onClick={() => {
              if (result) {
                confirm.mutate(result)
              }
            }}
          >
            {preview && preview.issues.length > 0 && preview.validatedRows > 0
              ? m.transfer_import_only_passed({ count: preview.validatedRows })
              : m.imports_confirm()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function getUserImportFileError(file: File | undefined) {
  if (!file) {
    return null
  }
  if (file.size === 0) {
    return m.common_file_empty()
  }
  if (file.size > IMPORT_MAX_FILE_BYTES) {
    return m.imports_file_too_large()
  }
  return /\.(csv|xlsx)$/i.test(file.name) ? null : m.transfer_import_format_error()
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
  const [format, setFormat] = useState<ExportFileFormat>('xlsx')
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
  const exceedsLimit = matchCount.data !== undefined && matchCount.data > EXPORT_DATASET_LIMIT
  const submitted = useTaskSubmitted('exports')
  const mutation = useMutation({
    mutationFn: (input: CreateUsersExportInput) => orpcClient.exports.createUsers(input),
    onSuccess: () => {
      submitted()
      close()
    },
    onError: (error) => applyServerError(error),
  })
  const anyFilter = Boolean(filters.keyword || filters.status || filters.departmentId)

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
            {exceedsLimit ? (
              <p className="text-destructive pt-1 text-xs">
                {m.transfer_export_count_limit({
                  limit: EXPORT_DATASET_LIMIT.toLocaleString(getLocale()),
                })}
              </p>
            ) : matchCount.data !== undefined ? (
              <p className="sr-only">{m.transfer_export_count_hint()}</p>
            ) : null}
          </div>
          {anyFilter && (
            <UsersExportFilters filters={filters} departmentLabel={departmentLabel} onlyApplied />
          )}
        </div>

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

        <DialogFooter className="flex-row flex-wrap items-center justify-between gap-x-3 border-t pt-3 sm:justify-between">
          <fieldset className="flex items-center gap-2">
            <legend className="sr-only">{m.exports_col_format()}</legend>
            <span className="text-muted-foreground text-xs font-medium" aria-hidden>
              {m.exports_col_format()}
            </span>
            <div className="bg-muted flex rounded-md p-0.5">
              {(['xlsx', 'csv'] as const).map((value) => (
                <label key={value} className="cursor-pointer">
                  <input
                    type="radio"
                    name={formatGroup}
                    value={value}
                    className="peer sr-only"
                    checked={format === value}
                    disabled={mutation.isPending}
                    onChange={() => setFormat(value)}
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
                !columns.length || matchCount.isLoading || exceedsLimit || mutation.isPending
              }
              onClick={() => mutation.mutate({ filters, columns, format })}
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
