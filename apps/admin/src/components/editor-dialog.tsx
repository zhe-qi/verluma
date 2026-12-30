import { getAiCreateForm, useAiFormRun } from '@/app/modules/ai.gen'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { AiCreateForm, SavedForm } from '@/config/ai-form'
import { applyServerError } from '@/lib/error-handler'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useFormatForDisplay } from '@tanstack/react-hotkeys'
import { Loader2 } from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import type { z } from 'zod'

type Fields = Record<string, string>

/** 保存时传入实际请求值。响应只提供 ID 与修订，不能代替用户提交的内容。 */
export function useAiEditor<T extends Fields>(
  pathname: string,
  schema: z.ZodType<T>,
  setOpen: (open: boolean) => void,
) {
  const report = useRef<((saved: SavedForm) => void) | null>(null)
  return {
    pathname,
    schema,
    setOpen,
    saved(values: T, { id, updatedAt }: Pick<SavedForm, 'id' | 'updatedAt'>) {
      report.current?.({ id, updatedAt, values })
    },
    // 保活标签隐藏时 React 会清理页面副作用，回执只绑定这次人工提交。
    async submit(send: () => Promise<void>, finish: (saved: SavedForm) => void) {
      report.current = finish
      try {
        await send()
      } finally {
        report.current = null
      }
    },
  }
}

interface EditorDialogProps {
  readonly open: boolean
  readonly title: string
  readonly saveLabel: string
  readonly className?: string
  readonly children: ReactNode
  readonly onClose: () => void
  readonly onCreateAnother?: () => void
  /** 表单值为 JSON，onSubmit 需等待实际写入完成并透传失败。 */
  readonly form: {
    readonly state: { readonly values: object; readonly isSubmitSuccessful: boolean }
    handleSubmit(): Promise<void>
  }
}

function focusError(element: HTMLFormElement) {
  const message = element.querySelector<HTMLElement>('[data-slot="form-message"]')
  const item = message?.closest('[data-slot="form-item"]')
  if (!item) {
    return
  }
  item.scrollIntoView({ block: 'nearest' })
  item
    .querySelector<HTMLElement>('input:enabled,textarea:enabled,button:enabled,[role="combobox"]')
    ?.focus({ preventScroll: true })
}

type AiEditorProps<T extends Fields> = EditorDialogProps & {
  readonly ai: ReturnType<typeof useAiEditor<T>>
  readonly form: {
    reset(values: T, options: { keepDefaultValues: boolean }): void
  }
}

export function EditorDialog<T extends Fields>(props: EditorDialogProps | AiEditorProps<T>) {
  if ('ai' in props) {
    const config = getAiCreateForm(props.ai.pathname)
    if (config) {
      return <AiEditor {...props} config={config} />
    }
  }
  return <DialogBody {...props} />
}

function AiEditor<T extends Fields>({
  ai,
  config,
  ...props
}: AiEditorProps<T> & { config: AiCreateForm }) {
  const { form, open, onClose } = props
  const { finish } = useAiFormRun(ai.pathname, {
    required: config.required,
    blocked: open,
    getDraft: () => form.state.values,
    prepare: async (fields) => {
      if (Object.keys(fields).some((key) => !config.input.includes(key))) {
        return
      }
      const values = ai.schema.safeParse(fields).data
      if (!values || Object.keys(values).some((key) => !config.input.includes(key))) {
        return
      }
      return () => {
        form.reset(values, { keepDefaultValues: true })
        ai.setOpen(true)
        return true
      }
    },
  })
  return (
    <DialogBody
      {...props}
      handleSubmit={() =>
        ai.submit(
          () => form.handleSubmit(),
          ({ id, updatedAt, values }) => {
            const entries = Object.entries(values).filter(
              ([key, value]) => config.input.includes(key) && typeof value === 'string',
            )
            finish({ id, updatedAt, values: Object.fromEntries(entries) })
          },
        )
      }
      onClose={() => {
        finish()
        onClose()
      }}
    />
  )
}

function DialogBody({
  open,
  title,
  saveLabel,
  className,
  children,
  onClose,
  onCreateAnother,
  form,
  handleSubmit = () => form.handleSubmit(),
}: EditorDialogProps & { handleSubmit?: () => Promise<void> }) {
  const formatForDisplay = useFormatForDisplay()
  const element = useRef<HTMLFormElement>(null)
  const initial = useRef<string | undefined>(undefined)
  const submitting = useRef(false)
  const [saving, setSaving] = useState<'save' | 'another' | null>(null)
  const [discard, setDiscard] = useState(false)
  const [revision, setRevision] = useState(0)

  // 编辑回填保留了新建默认值，比较打开时的快照才能识别手动改回原值。
  useLayoutEffect(() => {
    if (!open) {
      initial.current = undefined
    } else {
      initial.current ??= JSON.stringify(form.state.values)
    }
  }, [open, form])

  useLayoutEffect(() => {
    if (revision > 0) {
      element.current
        ?.querySelector<HTMLInputElement>(
          'input[data-slot="form-control"]:enabled:not([role="combobox"])',
        )
        ?.focus()
    }
  }, [revision])

  function requestClose() {
    if (submitting.current) {
      return
    }
    if (initial.current !== JSON.stringify(form.state.values)) {
      setDiscard(true)
      return
    }
    onClose()
  }

  async function submit(action: 'save' | 'another') {
    if (submitting.current || discard) {
      return
    }
    submitting.current = true
    setSaving(action)
    try {
      await handleSubmit()
      if (form.state.isSubmitSuccessful) {
        if (action === 'another' && onCreateAnother) {
          onCreateAnother()
          initial.current = JSON.stringify(form.state.values)
          // 重建控件，清除上一次密码可见性、复制反馈等局部状态。
          setRevision((value) => value + 1)
        } else {
          onClose()
        }
        return
      }
    } catch (error) {
      applyServerError(error, form)
    } finally {
      submitting.current = false
      setSaving(null)
    }
    requestAnimationFrame(() => {
      if (element.current) {
        focusError(element.current)
      }
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          requestClose()
        }
      }}
    >
      <DialogContent
        className={cn('flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0', className)}
        showCloseButton={!saving}
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4 pe-12">
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          ref={element}
          noValidate
          aria-busy={Boolean(saving)}
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            void submit('save')
          }}
          onKeyDown={(event) => {
            if (
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.key !== 'Enter' ||
              !(event.ctrlKey || event.metaKey)
            ) {
              return
            }
            event.preventDefault()
            if (!event.repeat) {
              void submit('save')
            }
          }}
        >
          <div
            key={revision}
            inert={Boolean(saving)}
            className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-5 py-4"
          >
            {children}
          </div>
          <DialogFooter className="bg-muted/20 shrink-0 flex-row flex-wrap justify-end border-t px-4 py-3">
            <Button
              type="button"
              variant="ghost"
              className="me-auto"
              disabled={Boolean(saving)}
              onClick={requestClose}
            >
              {m.common_cancel()}
            </Button>
            {onCreateAnother && (
              <Button
                type="button"
                variant="outline"
                className="relative"
                disabled={Boolean(saving)}
                onClick={() => void submit('another')}
              >
                {saving === 'another' && <Loader2 className="absolute motion-safe:animate-spin" />}
                <span className={saving === 'another' ? 'opacity-0' : undefined}>
                  {m.form_save_another()}
                </span>
              </Button>
            )}
            <Button
              type="submit"
              className="relative"
              disabled={Boolean(saving)}
              title={formatForDisplay('Mod+Enter')}
              aria-keyshortcuts="Control+Enter Meta+Enter"
            >
              {saving === 'save' && <Loader2 className="absolute motion-safe:animate-spin" />}
              <span className={saving === 'save' ? 'opacity-0' : undefined}>{saveLabel}</span>
            </Button>
          </DialogFooter>
        </form>
        <ConfirmDialog
          open={discard}
          onOpenChange={setDiscard}
          title={m.form_discard_title()}
          desc={m.form_discard_description()}
          cancelBtnText={m.form_keep_editing()}
          confirmText={m.form_discard_changes()}
          handleConfirm={() => {
            setDiscard(false)
            onClose()
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
