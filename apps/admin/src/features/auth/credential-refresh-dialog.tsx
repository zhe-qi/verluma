import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { m } from '@/paraglide/messages.js'
import { Loader2 } from 'lucide-react'
import { useTransition } from 'react'

export function CredentialRefreshDialog({
  title,
  onRetry,
  onClose,
  required = false,
}: {
  title: string
  onRetry: () => Promise<void>
  onClose: () => void
  required?: boolean
}) {
  const [pending, startTransition] = useTransition()
  return (
    <Dialog open onOpenChange={required || pending ? undefined : onClose}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{m.auth_profile_reload_failed()}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            {required ? m.login_sign_out() : m.common_close()}
          </Button>
          <Button disabled={pending} onClick={() => startTransition(onRetry)}>
            {pending && <Loader2 className="motion-safe:animate-spin" />}
            {m.auth_profile_reload()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
