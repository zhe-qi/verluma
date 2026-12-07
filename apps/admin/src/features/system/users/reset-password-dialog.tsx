import { PasswordInput } from '@/components/password-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { applyServerError } from '@/lib/error-handler'
import { LocalizedPasswordSchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayUserName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'

import type { AdminUser } from '@verluma/contract'

import { PasswordActions } from './password-field'

interface ResetPasswordDialogProps {
  readonly user: AdminUser | null
  readonly onOpenChange: (open: boolean) => void
}

/**
 * 管理员重置用户密码对话框：生成/填写新密码并按需强制用户下次登录修改密码。
 */
export function ResetPasswordDialog({ user, onOpenChange }: ResetPasswordDialogProps) {
  return (
    <Dialog open={Boolean(user)} onOpenChange={onOpenChange}>
      {user ? <ResetPasswordContent key={user.id} user={user} onOpenChange={onOpenChange} /> : null}
    </Dialog>
  )
}

interface ResetPasswordContentProps {
  readonly user: AdminUser
  readonly onOpenChange: (open: boolean) => void
}

function ResetPasswordContent({ user, onOpenChange }: ResetPasswordContentProps) {
  const queryClient = useQueryClient()
  const [newPassword, setNewPassword] = useState('')
  const [mustChangePassword, setMustChangePassword] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const resetMutation = useMutation({
    mutationFn: () =>
      orpcClient.users.resetPassword({ id: user.id, newPassword, mustChangePassword }),
    onSuccess: () => {
      toast.success(m.users_reset_success())
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      onOpenChange(false)
    },
    onError: (err) => applyServerError(err),
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = LocalizedPasswordSchema.safeParse(newPassword)
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? m.users_password_invalid())
      return
    }
    setError(null)
    resetMutation.mutate()
  }

  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{m.users_reset_title({ name: displayUserName(user) })}</DialogTitle>
      </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="border-border bg-muted/50 text-muted-foreground rounded-md border px-3 py-2 text-xs">
          {m.users_reset_account_label()}
          <span className="text-foreground font-mono">{user.username}</span>
        </div>
        <div className="space-y-2">
          <label htmlFor="reset-new-password" className="text-sm font-medium">
            {m.users_reset_new_password()}
          </label>
          <PasswordInput
            id="reset-new-password"
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
            placeholder={m.users_password_placeholder()}
            autoComplete="new-password"
          />
          <PasswordActions
            value={newPassword}
            onGenerate={setNewPassword}
            disabled={resetMutation.isPending}
          />
          {error ? <p className="text-destructive text-sm">{error}</p> : null}
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            checked={mustChangePassword}
            onCheckedChange={(value) => setMustChangePassword(Boolean(value))}
          />
          {m.users_reset_force_change()}
        </label>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {m.users_cancel()}
          </Button>
          <Button type="submit" disabled={resetMutation.isPending}>
            {m.users_reset_confirm()}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}
