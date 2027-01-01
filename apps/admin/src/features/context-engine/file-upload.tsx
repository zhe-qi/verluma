import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { ORPCError } from '@orpc/client'
import { useForm } from '@tanstack/react-form'
import { FileText, Upload } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import {
  ContextFileFormatSchema,
  ContextFileInputSchema,
  ContextFilePartSchema,
  ContextUploadSchema,
  IsoDateTimeRangeSchema,
  contextDirectBytes,
  contextPartBytes,
  contextPartsUnavailable,
  type ContextFileFormat,
  type ContextFileInput,
  type ContextSubmitOutput,
  type ContextUpload,
} from '@verluma/contract'
import { ErrorDataSchema } from '@verluma/contract/errors'

import { ContextDateTime } from './context-date-time'
import { SelectedDocument, useImportDestination, type Destination } from './import-destination'

interface Dates {
  validFrom: string
  validTo: string
}

export const emptyDates: Dates = { validFrom: '', validTo: '' }

// 与后台展示时间保持一致，不依赖使用者浏览器的本地时区。
export function contextTimestamp(value: string) {
  if (!value) {
    return undefined
  }
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? value + ':00+08:00' : 'invalid'
}

export function validity({ validFrom, validTo }: Dates) {
  const range = IsoDateTimeRangeSchema.safeParse({
    start: contextTimestamp(validFrom),
    end: contextTimestamp(validTo),
  })
  if (!range.success) {
    return undefined
  }
  return {
    ...(range.data.start && { validFrom: range.data.start }),
    ...(range.data.end && { validTo: range.data.end }),
  }
}

export function ValidityFields({ form, changed }: { form: unknown; changed: () => void }) {
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      {(['validFrom', 'validTo'] as const).map((name) => (
        <FormField
          key={name}
          form={form}
          name={name}
          render={({ field }) => (
            <FormItem className="min-w-0">
              <FormLabel>
                {name === 'validFrom' ? m.context_engine_file_from() : m.context_engine_file_to()}
              </FormLabel>
              <FormControl>
                <ContextDateTime
                  label={
                    name === 'validFrom' ? m.context_engine_file_from() : m.context_engine_file_to()
                  }
                  value={field.state.value}
                  change={(next) => {
                    changed()
                    field.handleChange(next)
                  }}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      ))}
      <p className="text-muted-foreground text-xs sm:col-span-2">
        {m.context_engine_file_validity()}
      </p>
    </div>
  )
}

function fileFormat(file: File | null, enabled: readonly ContextFileFormat[]) {
  const extension = file?.name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase()
  const parsed = ContextFileFormatSchema.safeParse(
    extension === 'jpg' ? 'jpeg' : extension === 'markdown' ? 'md' : extension,
  )
  return parsed.success && enabled.includes(parsed.data) ? parsed.data : undefined
}

function fileIssue(file: File | null, formats: readonly ContextFileFormat[]) {
  if (!fileFormat(file, formats)) {
    return m.context_engine_file_invalid()
  }
  if (!ContextFilePartSchema.shape.size.safeParse(file?.size).success) {
    return m.context_engine_file_size()
  }
  return undefined
}

function fileSize(bytes: number) {
  if (bytes < 1024) {
    return bytes + ' B'
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + ' KiB'
  }
  return (bytes / (1024 * 1024)).toFixed(2) + ' MiB'
}

function FilePicker({
  file,
  formats,
  accept,
  busy,
  select,
  blur,
}: {
  file: File | null
  formats?: readonly ContextFileFormat[]
  accept?: string
  busy: boolean
  select: (file: File | null) => void
  blur: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const errorId = useId()
  const [dragging, setDragging] = useState(false)
  const [multiple, setMultiple] = useState(false)
  const disabled = busy || !formats?.length
  const problem = multiple
    ? m.context_engine_single()
    : file
      ? fileIssue(file, formats ?? [])
      : undefined
  function choose(files: FileList | null) {
    if (disabled || !files?.length) {
      return
    }
    if (files.length !== 1) {
      setMultiple(true)
      select(null)
      return
    }
    setMultiple(false)
    select(files[0]!)
  }
  return (
    <FormItem className="min-w-0">
      <FormLabel>{m.context_engine_file_input()}</FormLabel>
      <FormControl>
        <Input
          type="file"
          ref={input}
          className="hidden"
          accept={accept}
          disabled={disabled}
          onChange={(event) => {
            choose(event.currentTarget.files)
            event.currentTarget.value = ''
          }}
        />
      </FormControl>
      <div
        className="min-w-0"
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault()
            event.dataTransfer.dropEffect = disabled ? 'none' : 'copy'
            setDragging(!disabled)
          }
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            setDragging(false)
          }
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          choose(event.dataTransfer.files)
        }}
      >
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onBlur={blur}
          onClick={() => input.current?.click()}
          data-dragging={dragging && !disabled ? '' : undefined}
          aria-invalid={!!problem}
          aria-describedby={errorId}
          className="data-[dragging]:border-primary data-[dragging]:bg-primary/5 h-auto min-h-24 w-full min-w-0 flex-col gap-1.5 border-dashed p-3 whitespace-normal"
        >
          {file ? (
            <FileText className="text-muted-foreground size-5" aria-hidden />
          ) : (
            <Upload className="text-muted-foreground size-5" aria-hidden />
          )}
          <span aria-live="polite" className="max-w-full truncate" title={file?.name}>
            {file?.name ?? m.context_engine_drop()}
          </span>
          {file && (
            <span className="text-muted-foreground text-xs tabular-nums">
              {fileSize(file.size)} · {m.context_engine_change_file()}
            </span>
          )}
        </Button>
      </div>
      <div id={errorId} className="empty:hidden">
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        ) : (
          <FormMessage role="alert" />
        )}
      </div>
    </FormItem>
  )
}

function encoded(bytes: Uint8Array) {
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64()
  }
  let text = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(text)
}

interface UploadAttempt {
  requestKey: string
  seal?: Extract<ContextUpload, { sha256: string }>
}

async function sendFile(
  input: Omit<ContextFileInput, 'base64' | 'requestKey'> & { validFrom?: string; validTo?: string },
  attempt: UploadAttempt,
  file: File,
  signal: AbortSignal,
  progress: (text: string) => void,
) {
  // 封口后即使回执丢失，服务端也可能已提交。先按原指纹核对，不重复占用分片额度。
  if (attempt.seal) {
    progress(m.context_engine_file_check_receipt())
    try {
      return await orpcClient.contextEngine.upload(ContextUploadSchema.parse(attempt.seal), {
        signal,
      })
    } catch (error) {
      signal.throwIfAborted()
      if (
        !(error instanceof ORPCError) ||
        error.code !== 'UNPROCESSABLE_ENTITY' ||
        ErrorDataSchema.safeParse(error.data).data?.params?.reason !== contextPartsUnavailable
      ) {
        throw error
      }
      attempt.seal = undefined
    }
  }
  const { requestKey } = attempt
  progress(m.context_engine_file_reading())
  const bytes = new Uint8Array(await file.arrayBuffer())
  signal.throwIfAborted()
  if (bytes.length <= contextDirectBytes) {
    const direct = ContextUploadSchema.parse({ ...input, requestKey, base64: encoded(bytes) })
    progress(m.context_engine_file_parsing())
    return orpcClient.contextEngine.upload(direct, { signal })
  }
  const { documentId } = input
  const total = Math.ceil(bytes.length / contextPartBytes)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  const shared = { documentId, requestKey, sha256, size: bytes.length }
  // 最多 32 片。收到前一片的确切回执才继续，不在缓存或本地存储保留原件。
  async function stage(index: number): Promise<void> {
    signal.throwIfAborted()
    if (index === total) {
      return
    }
    progress(m.context_engine_file_progress({ done: index, total }))
    const start = index * contextPartBytes
    const base64 = encoded(bytes.subarray(start, start + contextPartBytes))
    const receipt = await orpcClient.contextEngine.stageFile(
      { ...shared, index, base64 },
      { signal },
    )
    if (receipt.index !== index) {
      throw new Error(m.context_engine_file_failed())
    }
    return stage(index + 1)
  }
  await stage(0)
  signal.throwIfAborted()
  progress(m.context_engine_file_parsing())
  attempt.seal = { ...input, ...shared }
  return orpcClient.contextEngine.upload(ContextUploadSchema.parse(attempt.seal), {
    signal,
  })
}

export interface UploadTarget extends Destination {
  formats?: ContextFileFormat[]
}

export function FileUpload({
  target,
  close,
  saved,
}: {
  target: UploadTarget
  close: (refresh: boolean) => void
  saved: (receipt: ContextSubmitOutput & { documentId: string }) => void
}) {
  const destination = useImportDestination(target)
  const label = target.documentId ? m.context_engine_file_upload() : m.context_engine_import()
  const [formats, setFormats] = useState<ContextFileFormat[] | undefined>(target.formats)
  const [reload, setReload] = useState(0)
  const [progress, setProgress] = useState('')
  const [failed, setFailed] = useState(false)
  const attempt = useRef<UploadAttempt | null>(null)
  const pending = useRef<AbortController | null>(null)
  const manualTitle = useRef(false)
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (target.formats && !reload) {
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    void orpcClient.contextEngine.catalog({ limit: 1 }, { signal }).then(
      (result) => {
        if (!signal.aborted) {
          setFormats(result.formats)
        }
      },
      (error: unknown) => {
        if (!signal.aborted) {
          setFormats([])
          applyServerError(error)
        }
      },
    )
    return () => controller.abort()
  }, [target.formats, reload])

  function changed() {
    attempt.current = null
    setFailed(false)
    setProgress('')
  }
  const form = useForm({
    defaultValues: {
      title: '',
      file: null as File | null,
      ...emptyDates,
    },
    validators: {
      onSubmit: ({ value }) => {
        const fields: Partial<Record<keyof typeof value, string>> = {}
        if (!ContextFileInputSchema.shape.title.safeParse(value.title).success) {
          fields.title = m.context_engine_invalid_text()
        }
        const issue = fileIssue(value.file, formats ?? [])
        if (issue) {
          fields.file = issue
        }
        if (!validity(value)) {
          fields.validTo = m.context_engine_file_validity()
        }
        return Object.keys(fields).length ? { fields } : undefined
      },
    },
    onSubmit: async ({ value, formApi }) => {
      const { title, file } = value
      const format = fileFormat(file, formats ?? [])
      const dates = validity(value)
      if (!file || !format || !dates || pending.current) {
        return
      }
      attempt.current ??= { requestKey: crypto.randomUUID() }
      const controller = new AbortController()
      const { signal } = controller
      pending.current = controller
      setFailed(false)
      let documentId: string | undefined
      try {
        documentId = await destination.resolveDocument()
        if (!documentId) {
          return
        }
        signal.throwIfAborted()
        const result = await sendFile(
          { documentId, title, format, ...dates },
          attempt.current,
          file,
          signal,
          setProgress,
        )
        if (!signal.aborted) {
          saved({ documentId, ...result })
        }
      } catch (error) {
        if (!signal.aborted) {
          applyServerError(error, formApi)
          setFormats(undefined)
          setReload((n) => n + 1)
        }
        setFailed(!!documentId)
      } finally {
        setProgress('')
        pending.current = null
      }
    },
  })
  const accept = formats?.flatMap((format) =>
    format === 'jpeg' ? ['.jpg', '.jpeg'] : format === 'md' ? ['.md', '.markdown'] : ['.' + format],
  )
  return (
    <form.Subscribe selector={(state) => state.isSubmitting}>
      {(busy) => (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) {
              close(destination.refresh)
            }
          }}
        >
          <DialogContent
            className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
            showCloseButton={!busy}
          >
            <DialogHeader className="pe-6">
              <DialogTitle>{label}</DialogTitle>
              <DialogDescription>
                {target.documentId
                  ? m.context_engine_file_description()
                  : m.context_engine_import_hint()}
              </DialogDescription>
            </DialogHeader>
            <form
              className="grid min-w-0 gap-3"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault()
                void form.handleSubmit()
              }}
            >
              <fieldset className="grid min-w-0 gap-3" disabled={busy}>
                {target.documentId && <SelectedDocument target={target} />}
                <FormField
                  form={form}
                  name="file"
                  render={({ field }) => (
                    <FilePicker
                      file={field.state.value}
                      formats={formats}
                      busy={busy}
                      accept={accept?.join(',')}
                      blur={field.handleBlur}
                      select={(file) => {
                        changed()
                        field.handleChange(file)
                        if (!manualTitle.current) {
                          form.setFieldValue('title', file?.name.replace(/\.[^.]+$/, '') ?? '')
                        }
                      }}
                    />
                  )}
                />
                {!formats ? (
                  <p role="status">{m.common_loading()}</p>
                ) : formats.length ? (
                  <p className="text-muted-foreground text-xs wrap-anywhere">
                    {m.context_engine_file_type({ formats: accept!.join(' · ') })}
                  </p>
                ) : (
                  <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
                    <span>{m.context_engine_file_format_error()}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setFormats(undefined)
                        setReload((n) => n + 1)
                      }}
                    >
                      {m.common_retry()}
                    </Button>
                  </div>
                )}
                <FormField
                  form={form}
                  name="title"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{m.context_engine_document_title()}</FormLabel>
                      <FormControl>
                        <Input
                          required
                          value={field.state.value}
                          onBlur={field.handleBlur}
                          onChange={(e) => {
                            changed()
                            manualTitle.current = !!e.target.value.trim()
                            field.handleChange(e.target.value)
                          }}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                {!target.documentId && destination.fields(busy)}
                <ValidityFields form={form} changed={changed} />
              </fieldset>
              {failed && (
                <p role="alert" className="text-destructive text-sm">
                  {m.context_engine_file_retry()}
                </p>
              )}
              {progress && (
                <p role="status" className="text-sm tabular-nums">
                  {progress}
                </p>
              )}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => (busy ? pending.current?.abort() : close(destination.refresh))}
                >
                  {busy ? m.context_engine_file_cancel() : m.common_cancel()}
                </Button>
                <Button type="submit" disabled={busy || !formats?.length || !destination.ready}>
                  {busy ? m.common_loading() : label}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </form.Subscribe>
  )
}
