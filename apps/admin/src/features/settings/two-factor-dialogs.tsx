import { PasswordInput } from '@/components/password-input'
import { QrCodeSvg } from '@/components/qr-code-svg'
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
import { authClient } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Loader2, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const passwordSchema = z.object({
  password: z.string().min(1, { error: () => m.login_current_password_prompt() }),
})

const verifySchema = z.object({
  code: z
    .string()
    .min(6, { error: () => m.login_totp_placeholder() })
    .max(6, { error: () => m.settings_totp_code_length() }),
})

type PasswordValues = z.infer<typeof passwordSchema>
type VerifyValues = z.infer<typeof verifySchema>

function extractTotpSecret(totpURI: string): string {
  try {
    return new URL(totpURI).searchParams.get('secret') ?? ''
  } catch {
    return ''
  }
}

interface TwoFactorEnableDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export function TwoFactorEnableDialog({ open, onOpenChange }: TwoFactorEnableDialogProps) {
  const setProfile = useAuthStore((state) => state.auth.setProfile)
  const { settingsModalStyle } = useLayout()
  const queryClient = useQueryClient()
  const [step, setStep] = useState<'password' | 'verify'>('password')
  const [isLoading, setIsLoading] = useState(false)
  const [totpURI, setTotpURI] = useState('')
  const [backupCodes, setBackupCodes] = useState<readonly string[]>([])

  const passwordForm = useForm({
    onSubmit: ({ value }) => onPasswordSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: passwordSchema },
    defaultValues: { password: '' },
  })

  const verifyForm = useForm({
    onSubmit: ({ value }) => onVerifySubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: verifySchema },
    defaultValues: { code: '' },
  })

  const secret = extractTotpSecret(totpURI)

  function resetState() {
    setStep('password')
    setTotpURI('')
    setBackupCodes([])
    passwordForm.reset({ password: '' })
    verifyForm.reset({ code: '' })
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      resetState()
    }
    onOpenChange(next)
  }

  async function refreshProfile() {
    const me = await orpcClient.auth.me()
    setProfile(me)
    void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
  }

  async function onPasswordSubmit(data: PasswordValues) {
    setIsLoading(true)
    try {
      const result = await authClient.twoFactor.enable({ password: data.password })
      if (result.error) {
        toast.error(result.error.message || m.settings_enable_2fa_failed())
        return
      }
      if (result.data.method !== 'totp') {
        toast.error(m.settings_totp_only())
        return
      }
      setTotpURI(result.data.totpURI)
      setBackupCodes(result.data.backupCodes)
      setStep('verify')
    } catch (error) {
      applyServerError(error, passwordForm)
    } finally {
      setIsLoading(false)
    }
  }

  async function onVerifySubmit(data: VerifyValues) {
    setIsLoading(true)
    try {
      const result = await authClient.twoFactor.verifyTotp({ code: data.code })
      if (result.error) {
        toast.error(result.error.message || m.login_invalid_code())
        return
      }
      await refreshProfile()
      toast.success(m.settings_enabled_2fa())
      handleOpenChange(false)
    } catch (error) {
      applyServerError(error, verifyForm)
    } finally {
      setIsLoading(false)
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(m.settings_copied({ label }))
    } catch {
      toast.error(m.settings_copy_failed())
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent data-settings-style={settingsModalStyle} className="lg-subdialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.settings_enable_2fa()}</DialogTitle>
          <DialogDescription>
            {step === 'password' ? m.settings_enable_2fa_identity() : m.settings_enable_2fa_scan()}
          </DialogDescription>
        </DialogHeader>

        {step === 'password' ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void passwordForm.handleSubmit()
            }}
            className="grid gap-3"
          >
            <FormField
              form={passwordForm}
              name="password"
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
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={isLoading}
                onClick={() => handleOpenChange(false)}
              >
                {m.settings_cancel()}
              </Button>
              <Button type="submit" disabled={isLoading}>
                {isLoading ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                {m.settings_next()}
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="grid gap-3">
            <div className="flex justify-center">
              <div className="border-border rounded-lg border bg-white p-2">
                <QrCodeSvg value={totpURI} />
              </div>
            </div>

            <div className="space-y-1">
              <p className="text-muted-foreground text-xs font-medium">
                {m.settings_secret_manual_entry()}
              </p>
              <div className="flex items-center gap-2">
                <code className="border-border bg-muted/50 flex-1 truncate rounded-md border px-2 py-1.5 font-mono text-xs">
                  {secret || '—'}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={m.settings_copy_secret()}
                  onClick={() => void copyText(secret, m.settings_secret())}
                >
                  <Copy />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <p className="text-muted-foreground text-xs font-medium">
                  {m.settings_recovery_codes()}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void copyText(backupCodes.join('\n'), m.settings_recovery_codes())}
                >
                  <Copy className="size-3.5" />
                  {m.settings_copy()}
                </Button>
              </div>
              <div className="border-border grid max-h-24 grid-cols-2 gap-1 overflow-y-auto rounded-md border p-2 font-mono text-[0.6875rem]">
                {backupCodes.map((code) => (
                  <span key={code}>{code}</span>
                ))}
              </div>
              <p className="text-muted-foreground text-[0.6875rem]">{m.settings_recovery_save()}</p>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void verifyForm.handleSubmit()
              }}
              className="grid gap-3"
            >
              <FormField
                form={verifyForm}
                name="code"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{m.login_totp_label()}</FormLabel>
                    <FormControl>
                      <Input
                        placeholder={m.login_totp_placeholder()}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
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
                  onClick={() => handleOpenChange(false)}
                >
                  {m.settings_cancel()}
                </Button>
                <Button type="submit" disabled={isLoading}>
                  {isLoading ? <Loader2 className="animate-spin" /> : <Check />}
                  {m.settings_finish_2fa()}
                </Button>
              </DialogFooter>
            </form>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

interface TwoFactorDisableDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export function TwoFactorDisableDialog({ open, onOpenChange }: TwoFactorDisableDialogProps) {
  const setProfile = useAuthStore((state) => state.auth.setProfile)
  const { settingsModalStyle } = useLayout()
  const queryClient = useQueryClient()
  const [isLoading, setIsLoading] = useState(false)

  const form = useForm({
    onSubmit: ({ value }) => onSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: passwordSchema },
    defaultValues: { password: '' },
  })

  async function onSubmit(data: PasswordValues) {
    setIsLoading(true)
    try {
      const result = await authClient.twoFactor.disable({ password: data.password })
      if (result.error) {
        toast.error(result.error.message || m.settings_disable_2fa_failed())
        return
      }
      const me = await orpcClient.auth.me()
      setProfile(me)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      toast.success(m.settings_disabled_2fa())
      form.reset({ password: '' })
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
          <DialogTitle>{m.settings_disable_2fa()}</DialogTitle>
          <DialogDescription>{m.settings_disable_2fa_description()}</DialogDescription>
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
            name="password"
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
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isLoading}
              onClick={() => onOpenChange(false)}
            >
              {m.settings_cancel()}
            </Button>
            <Button type="submit" variant="destructive" disabled={isLoading}>
              {isLoading ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
              {m.settings_confirm_disable()}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
