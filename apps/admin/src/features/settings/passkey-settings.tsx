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
import { authClient, supportsPasskeys } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { Fingerprint, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

export function PasskeySettings() {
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
            ? '请重新登录后再添加通行密钥。'
            : '添加通行密钥未完成，请重试。',
        )
        return
      }
      setName('')
      toast.success('已添加通行密钥')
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
        toast.error('移除通行密钥失败，请重新登录后重试。')
        return
      }
      setSelected(null)
      toast.success('已移除通行密钥')
    } catch (cause) {
      applyServerError(cause)
    } finally {
      setPending(false)
    }
  }

  if (isPending) {
    return (
      <p role="status" className="text-muted-foreground text-xs">
        正在加载通行密钥…
      </p>
    )
  }
  if (error) {
    return (
      <div className="flex items-center gap-2">
        <p role="status" className="text-muted-foreground text-xs">
          通行密钥加载失败。
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
          重试
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {data && data.length > 0 ? (
        <ul className="divide-border divide-y">
          {data.map((passkey) => {
            const label = passkey.name || '通行密钥'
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
                  移除
                </Button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs">尚未添加通行密钥。</p>
      )}
      {supportsPasskeys() ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="通行密钥名称"
            placeholder="名称（选填）"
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
            添加通行密钥
          </Button>
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">当前浏览器环境无法添加通行密钥。</p>
      )}
      <AlertDialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setSelected(null)
          }
        }}
      >
        <AlertDialogContent initialFocus={false}>
          <AlertDialogHeader>
            <AlertDialogTitle>移除通行密钥</AlertDialogTitle>
            <AlertDialogDescription>
              移除后将无法使用「{selected?.name}」登录。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>取消</AlertDialogCancel>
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
              移除
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
