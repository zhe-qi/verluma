import { PasswordInput } from '@/components/password-input'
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
import { useRefreshAuthProfile } from '@/lib/auth-profile'
import { applyServerError } from '@/lib/error-handler'
import { ChangePasswordFormSchema } from '@/lib/form-validation'
import { orpcClient } from '@/lib/orpc'
import { performSignOut } from '@/lib/sign-out'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { KeyRound, Loader2, LogOut } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { type z } from 'zod'

import { CredentialRefreshDialog } from './credential-refresh-dialog'

type FormValues = z.infer<typeof ChangePasswordFormSchema>

export function ForceChangePasswordDialog() {
  const user = useAuthStore((state) => state.auth.user)
  const { refreshProfile, needsRetry } = useRefreshAuthProfile()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const [isLoading, setIsLoading] = useState(false)
  const [isSigningOutPending, setIsSigningOutPending] = useState(false)

  const form = useForm({
    onSubmit: ({ value }) => onSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: ChangePasswordFormSchema },
    defaultValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
    },
  })

  const open = user?.mustChangePassword === true

  async function onSubmit(data: FormValues) {
    setIsLoading(true)
    try {
      await orpcClient.auth.changePassword({
        currentPassword: data.currentPassword,
        newPassword: data.newPassword,
        revokeOtherSessions: true,
      })
      form.reset()
      toast.success(m.login_password_updated())
      await refreshProfile()
    } catch (error) {
      applyServerError(error, form)
    } finally {
      setIsLoading(false)
    }
  }

  async function handleSignOut() {
    if (isSigningOutPending) {
      return
    }
    setIsSigningOutPending(true)
    try {
      await performSignOut({
        queryClient,
        navigateToSignIn: () =>
          navigate({
            to: '/sign-in',
            search: { redirect: location.href },
            replace: true,
          }),
      })
    } finally {
      setIsSigningOutPending(false)
    }
  }

  if (open && needsRetry) {
    return (
      <CredentialRefreshDialog
        required
        title={m.login_password_updated()}
        onRetry={refreshProfile}
        onClose={() => void handleSignOut()}
      />
    )
  }

  return (
    <Dialog open={open} onOpenChange={() => undefined}>
      <DialogContent showCloseButton={false} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.login_force_password_change()}</DialogTitle>
          <DialogDescription>{m.login_force_password_description()}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void form.handleSubmit()
          }}
          className="grid gap-3"
        >
          <FormField
            form={form}
            name="currentPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.login_current_password()}</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder={m.login_current_password_prompt()}
                    autoComplete="current-password"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            form={form}
            name="newPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.login_new_password()}</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder={m.login_new_password_prompt()}
                    autoComplete="new-password"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            form={form}
            name="confirmPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.login_confirm_password()}</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder={m.login_confirm_password_prompt()}
                    autoComplete="new-password"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <DialogFooter className="sm:justify-between">
            <Button
              type="button"
              variant="outline"
              disabled={isLoading || isSigningOutPending}
              onClick={() => void handleSignOut()}
            >
              {isSigningOutPending ? (
                <Loader2 className="size-3.5 motion-safe:animate-spin" />
              ) : (
                <LogOut className="size-3.5" />
              )}
              {m.login_sign_out()}
            </Button>
            <Button type="submit" disabled={isLoading || isSigningOutPending}>
              {isLoading ? <Loader2 className="animate-spin" /> : <KeyRound />}
              {m.login_confirm_password_change()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
