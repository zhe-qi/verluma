import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useLayout } from '@/context/layout-provider'
import { authClient, supportsPasskeys } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Fingerprint, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

export function PasskeySettings() {
  const { settingsModalStyle } = useLayout()
  const { data, error, isPending, refetch } = authClient.useListPasskeys()
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [selected, setSelected] = useState<{ id: string; name: string } | null>(null)

  async function register() {
    setPending(true)
    try {
      const result = await authClient.passkey.addPasskey({ name: name.trim() || undefined })
      if (result.error) {
        toast.error(
          result.error.status === 401 || result.error.status === 403
            ? m.settings_passkey_sign_in_again()
            : m.settings_passkey_add_failed(),
        )
        return
      }
      setName('')
      toast.success(m.settings_passkey_added())
    } catch (cause) {
      applyServerError(cause)
    } finally {
      setPending(false)
    }
  }

  async function remove(id: string) {
    setPending(true)
    try {
      const result = await authClient.passkey.deletePasskey({ id })
      if (result.error) {
        toast.error(m.settings_passkey_remove_failed())
        return
      }
      setSelected(null)
      toast.success(m.settings_passkey_removed())
    } catch (cause) {
      applyServerError(cause)
    } finally {
      setPending(false)
    }
  }

  if (!isPending && error) {
    return (
      <div className="flex items-center gap-2">
        <p role="status" className="text-muted-foreground text-xs">
          {m.settings_passkeys_load_failed()}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
          {m.settings_retry()}
        </Button>
      </div>
    )
  }

  // 加载时按添加表单的实际换行预留空间，避免列表返回后推挤下方设置项。
  const pendingVisibility = isPending ? 'invisible' : undefined

  return (
    <div className="space-y-3">
      {isPending ? (
        <p role="status" className="text-muted-foreground text-xs">
          {m.settings_passkeys_loading()}
        </p>
      ) : data && data.length > 0 ? (
        <ul className="divide-border divide-y">
          {data.map((passkey) => {
            const label = passkey.name || m.settings_passkey()
            return (
              <li key={passkey.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 text-sm wrap-anywhere">{label}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => setSelected({ id: passkey.id, name: label })}
                >
                  {m.settings_remove()}
                </Button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs">{m.settings_passkeys_empty()}</p>
      )}
      {supportsPasskeys() ? (
        <div className={cn('flex flex-wrap items-center gap-2', pendingVisibility)}>
          <Input
            aria-label={m.settings_passkey_name()}
            placeholder={m.settings_passkey_name_placeholder()}
            className="max-w-48"
            maxLength={64}
            value={name}
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => void register()}
          >
            {pending && !selected ? (
              <Loader2 className="motion-safe:animate-spin" />
            ) : (
              <Fingerprint />
            )}
            {m.settings_passkey_add()}
          </Button>
        </div>
      ) : (
        <p className={cn('text-muted-foreground text-xs', pendingVisibility)}>
          {m.settings_passkeys_unsupported()}
        </p>
      )}
      <AlertDialog
        open={!isPending && selected !== null}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setSelected(null)
          }
        }}
      >
        <AlertDialogContent
          initialFocus={false}
          data-settings-style={settingsModalStyle}
          className="lg-subdialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{m.settings_passkey_remove()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.settings_passkey_remove_description({ name: selected?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>{m.settings_cancel()}</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={pending || selected === null}
              onClick={() => {
                if (selected) {
                  void remove(selected.id)
                }
              }}
            >
              {m.settings_remove()}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
