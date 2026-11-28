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
import { orpc, orpcClient } from '@/lib/orpc'
import { performSignOut } from '@/lib/sign-out'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { KeyRound, Loader2, LogOut } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import { PasswordSchema } from '@verluma/contract'

const formSchema = z
  .object({
    currentPassword: z.string().min(1, '请输入当前密码'),
    newPassword: PasswordSchema,
    confirmPassword: z.string().min(1, '请再次输入新密码'),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    path: ['confirmPassword'],
    message: '两次输入的密码不一致',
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
      toast.success('密码修改成功')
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
          <DialogTitle>请先修改密码</DialogTitle>
          <DialogDescription>
            首次登录或管理员已重置您的密码，请先修改密码后再继续使用系统。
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
            name="currentPassword"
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
          <FormField
            form={form}
            name="newPassword"
            render={({ field }) => (
              <FormItem>
                <FormLabel>新密码</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder="请输入新密码（至少 8 位）"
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
                <FormLabel>确认新密码</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder="请再次输入新密码"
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
              退出登录
            </Button>
            <Button type="submit" disabled={isLoading || isSigningOutPending}>
              {isLoading ? <Loader2 className="animate-spin" /> : <KeyRound />}
              确认修改
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
