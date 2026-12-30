import { EnterpriseLogin, EnterpriseRecovery } from '@/app/modules/enterprise-identity.gen'
import { isOAuthLogin } from '@/app/modules/oauth.gen'
import { PasswordInput } from '@/components/password-input'
import { Button } from '@/components/ui/button'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  DEV_QUICK_ACCOUNTS,
  authClient,
  getLoginCaptchaProvider,
  solveLoginCaptcha,
  supportsPasskeys,
  type DevQuickAccount,
} from '@/lib/auth-client'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ArrowRight, Fingerprint, Loader2, ShieldCheck } from 'lucide-react'
import { Suspense, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

// 当前登录页共用一次探测。探测失败后可在提交时重试，不缓存验证码或令牌。
const captchaProviderQuery = queryOptions({
  queryKey: ['login-captcha-provider'],
  queryFn: getLoginCaptchaProvider,
  staleTime: Infinity,
  gcTime: 0,
  retry: false,
})

const credentialsSchema = z.object({
  username: z.string().min(1, { error: () => m.login_username_required() }),
  password: z.string().min(1, { error: () => m.login_password_required() }),
})

const twoFactorSchema = z.object({
  code: z.string().min(1, { error: () => m.login_code_required() }),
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
  const [recoveryAvailable, setRecoveryAvailable] = useState(false)
  const [twoFactorMode, setTwoFactorMode] = useState<TwoFactorMode>('totp')
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const provider = useQuery(captchaProviderQuery)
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
    // OAuth 的后续地址由服务端验证签名后交给 Better Auth 跳转，不能再同时导航到管理台首页。
    if (isOAuthLogin()) {
      return
    }
    const me = await orpcClient.auth.me()
    queryClient.setQueryData(orpc.auth.me.queryKey(), me)
    auth.setProfile(me)
    toast.success(m.login_welcome({ name: me.user.name }))
    await navigate({ to: resolveTargetPath(), replace: true })
  }

  async function afterFirstFactor(requiresTwoFactor: boolean, recovery = false) {
    setRecoveryAvailable(recovery)
    if (requiresTwoFactor) {
      setTwoFactorMode('totp')
      twoFactorForm.reset({ code: '' })
      setStep('two-factor')
      toast.info(m.login_two_factor_notice())
      return
    }
    await completeSignIn()
  }

  async function onCredentialsSubmit(data: CredentialsValues) {
    setPhase('captcha')
    try {
      const captcha = await solveLoginCaptcha(await queryClient.fetchQuery(captchaProviderQuery))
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
        toast.error(signInResult.error.message || m.login_invalid_credentials())
        return
      }

      const requiresTwoFactor =
        Boolean(signInResult.data) &&
        (signInResult.data as { readonly twoFactorRedirect?: boolean }).twoFactorRedirect === true

      await afterFirstFactor(requiresTwoFactor)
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
        toast.error(verifyResult.error.message || m.login_invalid_code())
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
        toast.error(m.login_passkey_failed())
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
          <h1 className="text-3xl font-semibold tracking-tight">{m.login_two_factor_title()}</h1>
          <p className="text-muted-foreground text-sm">
            {twoFactorMode === 'totp' ? m.login_totp_description() : m.login_backup_description()}
          </p>
        </header>

        <FormField
          form={twoFactorForm}
          name="code"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                {twoFactorMode === 'totp' ? m.login_totp_label() : m.login_backup_label()}
              </FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    twoFactorMode === 'totp'
                      ? m.login_totp_placeholder()
                      : m.login_backup_placeholder()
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
                idle={m.login_verify_submit()}
                pending={phase === 'verify' ? m.login_verifying() : m.login_signing_in()}
              />
            ) : (
              m.login_verify_submit()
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
            {twoFactorMode === 'totp' ? m.login_use_backup() : m.login_use_totp()}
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
            {m.login_back_to_credentials()}
          </Button>
        </div>
        {recoveryAvailable && (
          <Suspense fallback={null}>
            <EnterpriseRecovery onDone={backToCredentials} />
          </Suspense>
        )}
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
        <h1 className="text-3xl font-semibold tracking-tight">{m.login_title()}</h1>
        <p className="text-muted-foreground text-sm">{m.login_description()}</p>
      </header>
      <FormField
        form={credentialsForm}
        name="username"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{m.login_username()}</FormLabel>
            <FormControl>
              <Input
                className="h-11 rounded-lg"
                placeholder={m.login_username_placeholder()}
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
              <FormLabel>{m.login_password()}</FormLabel>
              <span className="text-muted-foreground text-xs">{m.login_forgot_password()}</span>
            </div>
            <FormControl>
              <PasswordInput
                className="[&_input]:h-11 [&_input]:rounded-lg [&_input]:pe-10"
                placeholder={m.login_password_placeholder()}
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
                idle={m.login_submit()}
                pending={phase === 'captcha' ? m.login_checking_captcha() : m.login_signing_in()}
              />
            ) : (
              m.login_submit()
            )}
          </span>
          {isLoading && phase !== 'passkey' ? (
            <Loader2 className="motion-safe:animate-spin" />
          ) : (
            <ArrowRight className="motion-safe:transition-transform motion-safe:group-hover/button:translate-x-[3px]" />
          )}
        </Button>
        {!isOAuthLogin() && (
          <Suspense fallback={null}>
            <EnterpriseLogin
              disabled={isLoading}
              onPending={(pending) => setPhase(pending ? 'sign-in' : 'idle')}
              onComplete={afterFirstFactor}
            />
          </Suspense>
        )}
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
            {phase === 'passkey' ? m.login_verifying_passkey() : m.login_use_passkey()}
          </Button>
        ) : null}
        {provider.data === 'cap' && (
          <p className="text-muted-foreground flex items-center justify-center gap-1.5 text-xs">
            <ShieldCheck className="size-3.5" />
            {m.login_captcha_notice()}
          </p>
        )}
      </div>

      {!import.meta.env.PROD && (
        <div className="space-y-2.5">
          <p className="text-sm font-semibold">{m.login_quick_accounts()}</p>
          <div className="grid grid-cols-2 gap-2">
            {DEV_QUICK_ACCOUNTS.map((account) => (
              <Button
                key={account.username}
                type="button"
                variant="outline"
                className="auth-quick-account border-primary/60 bg-background text-foreground hover:border-primary hover:bg-primary/10 active:bg-primary/15 dark:border-primary/60 dark:bg-background dark:hover:bg-primary/10 dark:active:bg-primary/15 h-auto min-h-14 min-w-0 flex-col items-start gap-1 px-3 py-2.5 text-start whitespace-normal"
                disabled={isLoading}
                onClick={() => handleQuickFill(account)}
              >
                <span className="text-sm font-semibold">{account.username}</span>
                <span className="text-xs leading-snug">{account.roleDesc()}</span>
              </Button>
            ))}
          </div>
        </div>
      )}
    </form>
  )
}
