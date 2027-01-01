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
import { Textarea } from '@/components/ui/textarea'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useForm } from '@tanstack/react-form'
import { X } from 'lucide-react'
import { useRef, useState } from 'react'

import {
  ContextAvailabilitySchema,
  type ContextAvailability,
  ContextRevokeInputSchema,
  ContextSubmitInputSchema,
  type ContextRevokeInput,
  type ContextRevokeOutput,
  type ContextSubmitOutput,
} from '@verluma/contract'

import { BuildInspector } from './build-inspector'
import { DocumentLibrary, type LibraryAction } from './document-library'
import { emptyDates, FileUpload, ValidityFields, validity, type UploadTarget } from './file-upload'
import { SelectedDocument, useImportDestination, type Destination } from './import-destination'

type Receipt =
  | ContextAvailability
  | (ContextSubmitOutput & { documentId: string })
  | (ContextRevokeInput & ContextRevokeOutput)
const actions = {
  disable: { label: m.context_engine_disable, hint: m.context_engine_disable_hint },
  enable: { label: m.context_engine_enable, hint: m.context_engine_enable_hint },
  write: { label: m.context_engine_write_text, hint: m.context_engine_submit_hint },
  submit: { label: m.context_engine_submit, hint: m.context_engine_submit_hint },
  revoke: { label: m.context_engine_revoke, hint: m.context_engine_revoke_hint },
}
type Action = keyof typeof actions
const fields = {
  title: [m.context_engine_document_title, ContextSubmitInputSchema.shape.title],
  body: [m.context_engine_body, ContextSubmitInputSchema.shape.body],
} as const

function DocumentDialog({
  action,
  selected,
  close,
  saved,
}: {
  action: Action
  selected: (Destination & { revisionId?: string }) | null
  close: (refresh: boolean) => void
  saved: (result: Receipt) => void
}) {
  const destination = useImportDestination(selected ?? { documentId: '' })
  const requestKey = useRef<string | null>(null)
  const editing = action === 'submit' || action === 'write'
  const visible = editing ? (['title', 'body'] as const) : []
  const form = useForm({
    defaultValues: {
      title: '',
      body: '',
      ...emptyDates,
    },
    validators: {
      onSubmit: ({ value }) => {
        const errors: Partial<Record<keyof typeof value, string>> = {}
        if (editing && !validity(value)) {
          errors.validTo = m.context_engine_file_validity()
        }
        for (const name of visible) {
          const result = fields[name][1].safeParse(value[name])
          if (!result.success) {
            const issue = result.error.issues[0]
            errors[name] =
              issue.code === 'too_big'
                ? m.context_engine_too_long({ limit: String(issue.maximum) })
                : m.context_engine_invalid_text()
          }
        }
        return Object.keys(errors).length ? { fields: errors } : undefined
      },
    },
    onSubmit: async ({ value, formApi }) => {
      const { title, body } = value
      const revisionId = selected?.revisionId
      try {
        const documentId = await destination.resolveDocument()
        if (!documentId) {
          return
        }
        switch (action) {
          case 'write':
          case 'submit': {
            // 请求结果未知时沿用原键，表单变更后才分配新键。
            requestKey.current ??= crypto.randomUUID()
            const input = ContextSubmitInputSchema.parse({
              documentId,
              title,
              body,
              requestKey: requestKey.current,
              ...validity(value),
            })
            saved({
              documentId: input.documentId,
              ...(await orpcClient.contextEngine.submit(input)),
            })
            break
          }
          case 'enable':
          case 'disable': {
            const input = ContextAvailabilitySchema.parse({
              documentId,
              enabled: action === 'enable',
            })
            saved(await orpcClient.contextEngine.setEnabled(input))
            break
          }
          case 'revoke': {
            const input = ContextRevokeInputSchema.parse({ documentId, revisionId })
            saved({ ...input, ...(await orpcClient.contextEngine.revoke(input)) })
            break
          }
        }
      } catch (error) {
        applyServerError(error, formApi)
      }
    },
  })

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
            <DialogHeader>
              <DialogTitle>{actions[action].label()}</DialogTitle>
              <DialogDescription>{actions[action].hint()}</DialogDescription>
            </DialogHeader>
            <form
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault()
                void form.handleSubmit()
              }}
            >
              <fieldset className="grid min-w-0 gap-4" disabled={busy}>
                {selected && <SelectedDocument target={selected} />}
                {visible.map((name) => (
                  <FormField
                    key={name}
                    name={name}
                    form={form}
                    render={({ field }) => {
                      const Control = name === 'body' ? Textarea : Input
                      return (
                        <FormItem>
                          <FormLabel>{fields[name][0]()}</FormLabel>
                          <FormControl>
                            <Control
                              value={field.state.value}
                              required
                              spellCheck={false}
                              className={
                                name === 'body' ? 'max-h-[40dvh] min-h-40' : 'tabular-nums'
                              }
                              onChange={(event) => {
                                requestKey.current = null
                                field.handleChange(event.target.value)
                              }}
                              onBlur={field.handleBlur}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )
                    }}
                  />
                ))}
                {action === 'write' && destination.fields(busy)}
                {editing && (
                  <ValidityFields
                    form={form}
                    changed={() => {
                      requestKey.current = null
                    }}
                  />
                )}
              </fieldset>
              <DialogFooter className="mt-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => close(destination.refresh)}
                  disabled={busy}
                >
                  {m.common_cancel()}
                </Button>
                <Button
                  type="submit"
                  variant={action === 'revoke' || action === 'disable' ? 'destructive' : 'default'}
                  disabled={busy || !destination.ready}
                >
                  {busy
                    ? m.common_loading()
                    : action === 'revoke'
                      ? m.context_engine_confirm_revoke()
                      : actions[action].label()}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </form.Subscribe>
  )
}

function ReceiptDetails({ result }: { result: Receipt }) {
  return (
    <div role="status" className="min-w-0 space-y-1 text-sm wrap-anywhere tabular-nums">
      {'enabled' in result && (
        <p>{result.enabled ? m.context_engine_enabled() : m.context_engine_disabled()}</p>
      )}
      {'buildId' in result && (
        <div className="flex flex-wrap gap-x-2">
          <p>{result.created ? m.context_engine_submitted() : m.context_engine_reused()}</p>
          <p>{m.context_engine_sequence({ seq: result.publishSeq })}</p>
        </div>
      )}
      {'revoked' in result && (
        <p>{result.revoked ? m.context_engine_revoked() : m.context_engine_unchanged()}</p>
      )}
      <details className="text-muted-foreground text-xs">
        <summary className="w-fit cursor-pointer">{m.context_engine_library_technical()}</summary>
        <p>
          {m.context_engine_document()} {result.documentId}
        </p>
        {'revisionId' in result && (
          <p>
            {m.context_engine_revision()} {result.revisionId}
          </p>
        )}
        {'buildId' in result && (
          <p>
            {m.context_engine_build()} {result.buildId}
          </p>
        )}
      </details>
    </div>
  )
}

export function DocumentActions() {
  const [inspecting, setInspecting] = useState<{ documentId: string; buildId: string } | null>(null)
  const [selected, setSelected] = useState<(Destination & { revisionId?: string }) | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [target, setTarget] = useState<UploadTarget | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [result, setResult] = useState<Receipt | null>(null)
  function close(reload: boolean) {
    setAction(null)
    setTarget(null)
    if (reload) {
      setRefresh((value) => value + 1)
    }
  }
  function saved(receipt: Receipt) {
    setResult(receipt)
    close(true)
  }
  function choose(next: LibraryAction) {
    switch (next.kind) {
      case 'create':
        setTarget({
          documentId: '',
          collectionId: next.collectionId,
          collectionName: next.collectionName,
        })
        break
      case 'inspect':
        setInspecting(next)
        break
      case 'upload':
        setTarget(next.target)
        break
      case 'saved':
        saved(next.receipt)
        break
      case 'enable':
      case 'disable':
      case 'submit':
      case 'revoke':
        setSelected(next)
        setAction(next.kind)
        break
    }
  }
  return (
    <>
      {result && (
        <div className="bg-muted/50 mx-4 mt-4 flex flex-wrap items-start gap-2 rounded-xl border p-3">
          <div className="min-w-0 flex-1 basis-60">
            <ReceiptDetails result={result} />
          </div>
          {'buildId' in result && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                setInspecting({ documentId: result.documentId, buildId: result.buildId })
              }
            >
              {m.context_engine_inspect()}
            </Button>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={m.context_engine_workspace_dismiss()}
            onClick={() => setResult(null)}
          >
            <X />
          </Button>
        </div>
      )}
      <DocumentLibrary
        refresh={refresh}
        action={choose}
        onWrite={() => {
          setSelected(null)
          setAction('write')
        }}
        onImport={() => setTarget({ documentId: '' })}
      />
      {target && <FileUpload target={target} close={close} saved={saved} />}
      {inspecting && (
        <BuildInspector
          documentId={inspecting.documentId}
          buildId={inspecting.buildId}
          close={() => setInspecting(null)}
          retry={(id) => {
            setInspecting(null)
            setSelected({ documentId: id })
            setAction('submit')
          }}
        />
      )}
      {action && <DocumentDialog action={action} selected={selected} close={close} saved={saved} />}
    </>
  )
}
