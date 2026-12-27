import { PasswordInput } from '@/components/password-input'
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
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { useLayout } from '@/context/layout-provider'
import { applyServerError } from '@/lib/error-handler'
import { ChangePasswordFormSchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { KeyRound, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const formSchema = ChangePasswordFormSchema.safeExtend({ revokeOtherSessions: z.boolean() })

type FormValues = z.infer<typeof formSchema>

interface ChangePasswordDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export function ChangePasswordDialog({ open, onOpenChange }: ChangePasswordDialogProps) {
  const { settingsModalStyle } = useLayout()
  const queryClient = useQueryClient()
  const [isLoading, setIsLoading] = useState(false)

  const form = useForm({
    onSubmit: ({ value }) => onSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: formSchema },
    defaultValues: {
      currentPassword: '',
      newPassword: '',
      confirmPassword: '',
      revokeOtherSessions: true,
    },
  })

  async function onSubmit(data: FormValues) {
    setIsLoading(true)
    try {
      await orpcClient.auth.changePassword({
        currentPassword: data.currentPassword,
        newPassword: data.newPassword,
        revokeOtherSessions: data.revokeOtherSessions,
      })
      if (data.revokeOtherSessions) {
        void queryClient.invalidateQueries({ queryKey: orpc.auth.listSessions.key() })
        void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      }
      toast.success(m.login_password_updated())
      onOpenChange(false)
    } catch (error) {
      applyServerError(error, form)
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) {
          form.reset()
        }
      }}
    >
      <DialogContent data-settings-style={settingsModalStyle} className="lg-subdialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.settings_edit_password()}</DialogTitle>
          <DialogDescription>{m.settings_edit_password_description()}</DialogDescription>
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
          <FormField
            form={form}
            name="revokeOtherSessions"
            render={({ field }) => (
              <FormItem className="flex flex-row items-center gap-2 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.state.value}
                    onCheckedChange={(checked) => field.handleChange(Boolean(checked))}
                  />
                </FormControl>
                <FormLabel className="cursor-pointer font-normal">
                  {m.settings_revoke_sessions()}
                </FormLabel>
              </FormItem>
            )}
          />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isLoading}
              onClick={() => onOpenChange(false)}
            >
              {m.settings_cancel()}
            </Button>
            <Button type="submit" disabled={isLoading}>
              {isLoading ? <Loader2 className="animate-spin" /> : <KeyRound />}
              {m.login_confirm_password_change()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
