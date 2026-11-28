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
import { authClient } from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Loader2, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const passwordSchema = z.object({
  password: z.string().min(1, '请输入当前密码'),
})

const verifySchema = z.object({
  code: z.string().min(6, '请输入 6 位动态验证码').max(6, '动态验证码为 6 位'),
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
        toast.error(result.error.message || '开启两步验证失败，请重试')
        return
      }
      if (result.data.method !== 'totp') {
        toast.error('当前仅支持基于 TOTP 的两步验证')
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
        toast.error(result.error.message || '验证码校验失败，请重试')
        return
      }
      await refreshProfile()
      toast.success('两步验证已开启')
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
      toast.success(`已复制${label}`)
    } catch {
      toast.error('复制失败，请手动选择复制')
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>开启两步验证</DialogTitle>
          <DialogDescription>
            {step === 'password'
              ? '请输入当前密码以确认身份，随后使用两步验证器完成绑定。'
              : '使用两步验证器（如 Google Authenticator）扫描二维码，并输入生成的 6 位动态验证码完成绑定。'}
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
                  <FormLabel>当前密码</FormLabel>
                  <FormControl>
                    <PasswordInput
                      placeholder="请输入当前密码"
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
                取消
              </Button>
              <Button type="submit" disabled={isLoading}>
                {isLoading ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                下一步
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
              <p className="text-muted-foreground text-xs font-medium">无法扫描？手动输入密钥</p>
              <div className="flex items-center gap-2">
                <code className="border-border bg-muted/50 flex-1 truncate rounded-md border px-2 py-1.5 font-mono text-xs">
                  {secret || '—'}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="复制密钥"
                  onClick={() => void copyText(secret, '密钥')}
                >
                  <Copy />
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <p className="text-muted-foreground text-xs font-medium">备用恢复码</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void copyText(backupCodes.join('\n'), '备用恢复码')}
                >
                  <Copy className="size-3.5" />
                  复制
                </Button>
              </div>
              <div className="border-border grid max-h-24 grid-cols-2 gap-1 overflow-y-auto rounded-md border p-2 font-mono text-[11px]">
                {backupCodes.map((code) => (
                  <span key={code}>{code}</span>
                ))}
              </div>
              <p className="text-muted-foreground text-[11px]">
                请妥善保存备用恢复码，且在完成验证前不要关闭此窗口。
              </p>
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
                    <FormLabel>动态验证码</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="请输入 6 位动态验证码"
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
                  取消
                </Button>
                <Button type="submit" disabled={isLoading}>
                  {isLoading ? <Loader2 className="animate-spin" /> : <Check />}
                  完成绑定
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
        toast.error(result.error.message || '关闭两步验证失败，请重试')
        return
      }
      const me = await orpcClient.auth.me()
      setProfile(me)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      toast.success('两步验证已关闭')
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
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>关闭两步验证</DialogTitle>
          <DialogDescription>
            关闭后登录将仅需账号与密码，账号安全性会降低。请输入当前密码以确认操作。
          </DialogDescription>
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
                <FormLabel>当前密码</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder="请输入当前密码"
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
              取消
            </Button>
            <Button type="submit" variant="destructive" disabled={isLoading}>
              {isLoading ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
              确认关闭
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
