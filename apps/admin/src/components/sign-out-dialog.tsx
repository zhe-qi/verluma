import { ConfirmDialog } from '@/components/confirm-dialog'
import { performSignOut } from '@/lib/sign-out'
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
      title="退出登录"
      desc="确定要退出当前账号吗？退出后需要重新登录才能继续访问控制台。"
      confirmText={isLoading ? '正在退出' : '确认退出'}
      cancelBtnText="取消"
      isLoading={isLoading}
      destructive
      handleConfirm={() => void handleSignOut()}
      className="sm:max-w-sm"
    />
  )
}
