import { Button } from '@/components/ui/button'
import { generateStrongPassword } from '@/lib/password-generator'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

interface PasswordActionsProps {
  readonly value: string
  readonly onGenerate: (password: string) => void
  readonly disabled?: boolean
}

/**
 * 密码输入辅助操作：一键生成强随机密码并复制到剪贴板，供「新建用户」与「重置密码」复用。
 * 复制依赖 Web Crypto 环境下的 `navigator.clipboard`，不可用时提示手动复制。
 */
export function PasswordActions({ value, onGenerate, disabled = false }: PasswordActionsProps) {
  const [copied, setCopied] = useState(false)

  async function handleCopy() {
    if (!value) {
      toast.error('请先生成或输入密码')
      return
    }
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      toast.success('密码已复制到剪贴板')
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error('复制失败，请手动选择并复制')
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => onGenerate(generateStrongPassword())}
      >
        <RefreshCw className="size-3.5" />
        随机生成
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        复制密码
      </Button>
    </div>
  )
}
