import { PasswordInput } from '@/components/password-input'
import { Button } from '@/components/ui/button'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  DEV_QUICK_ACCOUNTS,
  authClient,
  solveLoginCaptcha,
  supportsPasskeys,
  type DevQuickAccount,
} from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, Fingerprint, Loader2, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const credentialsSchema = z.object({
  username: z.string().min(1, '请输入登录账号'),
  password: z.string().min(1, '请输入登录密码'),
})

const twoFactorSchema = z.object({
  code: z.string().min(1, '请输入验证码'),
})

type CredentialsValues = z.infer<typeof credentialsSchema>
type TwoFactorValues = z.infer<typeof twoFactorSchema>
type TwoFactorMode = 'totp' | 'backup'

interface UserAuthFormProps extends React.HTMLAttributes<HTMLFormElement> {
  readonly redirectTo?: string
}

function PendingLabel({ idle, pending }: { idle: string; pending: string }) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    // 快速请求只切换图标，避免按钮文案短暂闪现。
    const timer = window.setTimeout(() => setVisible(true), 180)
    return () => window.clearTimeout(timer)
  }, [])
  return visible ? pending : idle
}

export function UserAuthForm({ className, redirectTo, ...props }: UserAuthFormProps) {
  const [phase, setPhase] = useState<'idle' | 'captcha' | 'sign-in' | 'verify' | 'passkey'>('idle')
  const isLoading = phase !== 'idle'
  const [step, setStep] = useState<'credentials' | 'two-factor'>('credentials')
  const [twoFactorMode, setTwoFactorMode] = useState<TwoFactorMode>('totp')
  const navigate = useNavigate()
  const { auth } = useAuthStore()

  const credentialsForm = useForm({
    onSubmit: ({ value }) => onCredentialsSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: credentialsSchema },
    defaultValues: {
      username: '',
      password: '',
    },
  })

  const twoFactorForm = useForm({
    onSubmit: ({ value }) => onTwoFactorSubmit(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: twoFactorSchema },
    defaultValues: {
      code: '',
    },
  })

  function resolveTargetPath(): string {
    const isSafeRelativeRedirect =
      Boolean(redirectTo) &&
      redirectTo!.startsWith('/') &&
      !redirectTo!.startsWith('//') &&
      !redirectTo!.startsWith('/\\') &&
      !redirectTo!.startsWith('/sign-in')
    return isSafeRelativeRedirect ? redirectTo! : '/'
  }

  async function completeSignIn() {
    const me = await orpcClient.auth.me()
    auth.setProfile(me)
    toast.success(`欢迎回来，${me.user.name}`)
    await navigate({ to: resolveTargetPath(), replace: true })
  }

  async function onCredentialsSubmit(data: CredentialsValues) {
    setPhase('captcha')
    try {
      const captcha = await solveLoginCaptcha()
      setPhase('sign-in')
      const signInResult = await authClient.signIn.username({
        username: data.username,
        password: data.password,
        fetchOptions: {
          headers: {
            'x-captcha-token': captcha.token,
          },
        },
      })

      if (signInResult.error) {
        toast.error(signInResult.error.message || '账号或密码错误')
        return
      }

      const requiresTwoFactor =
        Boolean(signInResult.data) &&
        (signInResult.data as { readonly twoFactorRedirect?: boolean }).twoFactorRedirect === true

      if (requiresTwoFactor) {
        setTwoFactorMode('totp')
        twoFactorForm.reset({ code: '' })
        setStep('two-factor')
        toast.info('该账号已开启两步验证，请输入动态验证码')
        return
      }

      await completeSignIn()
    } catch (error) {
      applyServerError(error, credentialsForm)
    } finally {
      setPhase('idle')
    }
  }

  async function onTwoFactorSubmit(data: TwoFactorValues) {
    setPhase('verify')
    try {
      const verifyResult =
        twoFactorMode === 'totp'
          ? await authClient.twoFactor.verifyTotp({ code: data.code })
          : await authClient.twoFactor.verifyBackupCode({ code: data.code })

      if (verifyResult.error) {
        toast.error(verifyResult.error.message || '验证码校验失败，请重试')
        return
      }

      setPhase('sign-in')
      await completeSignIn()
    } catch (error) {
      applyServerError(error, twoFactorForm)
    } finally {
      setPhase('idle')
    }
  }

  async function onPasskeySignIn() {
    setPhase('passkey')
    try {
      const result = await authClient.signIn.passkey({ autoFill: false })
      if (result.error) {
        toast.error('通行密钥登录未完成，请重试或使用账号密码登录。')
        return
      }
      await completeSignIn()
    } catch (error) {
      applyServerError(error)
    } finally {
      setPhase('idle')
    }
  }

  function handleQuickFill(account: DevQuickAccount) {
    credentialsForm.setFieldValue('username', account.username)
    credentialsForm.setFieldValue('password', account.password)
  }

  function backToCredentials() {
    setStep('credentials')
    setTwoFactorMode('totp')
    twoFactorForm.reset({ code: '' })
  }

  if (step === 'two-factor') {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void twoFactorForm.handleSubmit()
        }}
        className={cn('grid gap-5', className)}
        {...props}
      >
        <header className="space-y-2">
          <h1 className="text-3xl font-semibold tracking-tight">两步验证</h1>
          <p className="text-muted-foreground text-sm">
            {twoFactorMode === 'totp'
              ? '请打开验证器，输入当前的动态验证码。'
              : '请输入为此账号保存的备用恢复码。'}
          </p>
        </header>

        <FormField
          form={twoFactorForm}
          name="code"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{twoFactorMode === 'totp' ? '动态验证码' : '备用恢复码'}</FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    twoFactorMode === 'totp' ? '请输入 6 位动态验证码' : '请输入备用恢复码'
                  }
                  className="h-11 rounded-lg"
                  autoComplete="one-time-code"
                  inputMode={twoFactorMode === 'totp' ? 'numeric' : 'text'}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={field.handleBlur}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <Button type="submit" className="h-11 rounded-lg" disabled={isLoading}>
          {isLoading ? <Loader2 className="motion-safe:animate-spin" /> : <ShieldCheck />}
          <span aria-live="polite">
            {isLoading ? (
              <PendingLabel
                idle="验证并登录"
                pending={phase === 'verify' ? '正在验证' : '正在登录'}
              />
            ) : (
              '验证并登录'
            )}
          </span>
        </Button>

        <div className="flex items-center justify-between">
          <Button
            type="button"
            variant="link"
            size="sm"
            className="px-0"
            disabled={isLoading}
            onClick={() => setTwoFactorMode((mode) => (mode === 'totp' ? 'backup' : 'totp'))}
          >
            {twoFactorMode === 'totp' ? '使用备用恢复码' : '使用动态验证码'}
          </Button>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="px-0"
            disabled={isLoading}
            onClick={backToCredentials}
          >
            <ArrowLeft className="size-3.5" />
            返回重新登录
          </Button>
        </div>
      </form>
    )
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void credentialsForm.handleSubmit()
      }}
      className={cn('grid gap-5', className)}
      {...props}
    >
      <header className="mb-1 space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">登录控制台</h1>
        <p className="text-muted-foreground text-sm">请输入您的管理账号和密码。</p>
      </header>
      <FormField
        form={credentialsForm}
        name="username"
        render={({ field }) => (
          <FormItem>
            <FormLabel>账号</FormLabel>
            <FormControl>
              <Input
                className="h-11 rounded-lg"
                placeholder="请输入账号"
                autoComplete="username"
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
        form={credentialsForm}
        name="password"
        render={({ field }) => (
          <FormItem>
            <div className="flex items-center justify-between">
              <FormLabel>密码</FormLabel>
              <span className="text-muted-foreground text-xs">忘记密码请联系管理员</span>
            </div>
            <FormControl>
              <PasswordInput
                className="[&_input]:h-11 [&_input]:rounded-lg [&_input]:pe-10"
                placeholder="请输入密码"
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

      <div className="grid gap-3">
        <Button type="submit" className="h-11 rounded-lg" disabled={isLoading}>
          <span aria-live="polite">
            {phase === 'captcha' || phase === 'sign-in' ? (
              <PendingLabel
                idle="登录"
                pending={phase === 'captcha' ? '正在安全校验' : '正在登录'}
              />
            ) : (
              '登录'
            )}
          </span>
          {isLoading && phase !== 'passkey' ? (
            <Loader2 className="motion-safe:animate-spin" />
          ) : (
            <ArrowRight className="motion-safe:transition-transform motion-safe:group-hover/button:translate-x-[3px]" />
          )}
        </Button>
        {supportsPasskeys() ? (
          <Button
            type="button"
            variant="outline"
            className="h-11 rounded-lg"
            disabled={isLoading}
            onClick={() => void onPasskeySignIn()}
          >
            {phase === 'passkey' ? (
              <Loader2 className="motion-safe:animate-spin" />
            ) : (
              <Fingerprint />
            )}
            {phase === 'passkey' ? '正在验证通行密钥' : '使用通行密钥登录'}
          </Button>
        ) : null}
        <p className="text-muted-foreground flex items-center justify-center gap-1.5 text-xs">
          <ShieldCheck className="size-3.5" />
          已启用 Cap.js 人机校验保护
        </p>
      </div>

      {!import.meta.env.PROD && (
        <div className="border-border space-y-2.5 border-t pt-4">
          <p className="text-muted-foreground text-xs font-medium">快速填入测试账号</p>
          <div className="grid grid-cols-2 gap-2">
            {DEV_QUICK_ACCOUNTS.map((account) => (
              <Button
                key={account.username}
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-w-0 flex-col items-start gap-1 rounded-lg px-3 py-2 text-left whitespace-normal"
                disabled={isLoading}
                onClick={() => handleQuickFill(account)}
              >
                <span className="text-foreground text-xs font-medium">{account.username}</span>
                <span className="text-muted-foreground text-[11px]">{account.roleDesc}</span>
              </Button>
            ))}
          </div>
        </div>
      )}
    </form>
  )
}
