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
import { useLayout } from '@/context/layout-provider'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { type AdminAuthProfile, useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, Save } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { NonEmptyStringSchema } from '@verluma/contract'

const formSchema = z.object({
  name: NonEmptyStringSchema.max(100),
})

type FormValues = z.infer<typeof formSchema>

interface ProfileDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly profile: AdminAuthProfile
}

export function ProfileDialog({ open, onOpenChange, profile }: ProfileDialogProps) {
  const setProfile = useAuthStore((state) => state.auth.setProfile)
  const { settingsModalStyle } = useLayout()
  const queryClient = useQueryClient()
  const [isLoading, setIsLoading] = useState(false)

  const form = useForm({
    onSubmit: ({ value }) => onSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: formSchema },
    defaultValues: {
      name: profile.name,
    },
  })

  async function onSubmit(data: FormValues) {
    setIsLoading(true)
    try {
      await orpcClient.auth.updateProfile({ name: data.name })
      const me = await orpcClient.auth.me()
      setProfile(me)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      toast.success(m.settings_profile_updated())
      onOpenChange(false)
    } catch (error) {
      applyServerError(error, form)
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-settings-style={settingsModalStyle} className="lg-subdialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.settings_edit_profile()}</DialogTitle>
          <DialogDescription>{m.settings_edit_profile_description()}</DialogDescription>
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
            name="name"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.settings_display_name()}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={m.settings_display_name_prompt()}
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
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
              {isLoading ? <Loader2 className="animate-spin" /> : <Save />}
              {m.settings_save()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
