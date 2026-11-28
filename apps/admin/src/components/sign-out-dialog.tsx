import { ConfirmDialog } from '@/components/confirm-dialog'
import { performSignOut } from '@/lib/sign-out'
import { m } from '@/paraglide/messages.js'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'

interface SignOutDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

export function SignOutDialog({ open, onOpenChange }: SignOutDialogProps) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [isLoading, setIsLoading] = useState(false)

  const handleSignOut = async () => {
    if (isLoading) {
      return
    }
    setIsLoading(true)
    try {
      // 主动退出后不复用原地址：重新登录回到概览看板，避免旧页面与其标签被重新打开
      await performSignOut({
        queryClient,
        navigateToSignIn: () => navigate({ to: '/sign-in', replace: true }),
      })
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        // 退出进行中不允许再次点击或通过遮罩关闭，避免请求与跳转被打断
        if (!isLoading) {
          onOpenChange(next)
        }
      }}
      title={m.sign_out_title()}
      desc={m.sign_out_description()}
      confirmText={isLoading ? m.sign_out_pending() : m.sign_out_confirm()}
      cancelBtnText={m.common_cancel()}
      isLoading={isLoading}
      destructive
      handleConfirm={() => void handleSignOut()}
      className="sm:max-w-sm"
    />
  )
}
