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
import { applyServerError } from '@/lib/error-handler'
import { LocalizedPasswordSchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { performSignOut } from '@/lib/sign-out'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { KeyRound, Loader2, LogOut } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const formSchema = z
  .object({
    currentPassword: z.string().min(1, { error: () => m.login_current_password_prompt() }),
    newPassword: LocalizedPasswordSchema,
    confirmPassword: z.string().min(1, { error: () => m.login_confirm_password_prompt() }),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    path: ['confirmPassword'],
    error: () => m.login_passwords_differ(),
  })

type FormValues = z.infer<typeof formSchema>

export function ForceChangePasswordDialog() {
  const user = useAuthStore((state) => state.auth.user)
  const setProfile = useAuthStore((state) => state.auth.setProfile)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const [isLoading, setIsLoading] = useState(false)
  const [isSigningOutPending, setIsSigningOutPending] = useState(false)

  const form = useForm({
    onSubmit: ({ value }) => onSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: formSchema },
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
      const me = await orpcClient.auth.me()
      setProfile(me)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      form.reset()
      toast.success(m.login_password_updated())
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
