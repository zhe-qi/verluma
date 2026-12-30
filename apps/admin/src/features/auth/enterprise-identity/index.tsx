import { installed } from '@/app/modules/departments.gen'
import { Button } from '@/components/ui/button'
import { API_BASE_URL } from '@/lib/api-base'
import { authClient } from '@/lib/auth-client'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { QrCode, Smartphone } from 'lucide-react'
import { useEffect, useEffectEvent } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

const optionsSchema = z.array(
  z.object({
    id: z.uuid(),
    platform: z.enum(['wecom', 'dingtalk', 'feishu']),
    enterpriseId: z.string(),
    web: z.boolean(),
    client: z.boolean(),
  }),
)
const names = {
  wecom: m.enterprise_identity_wecom,
  dingtalk: m.enterprise_identity_dingtalk,
  feishu: m.enterprise_identity_feishu,
}
const startSchema = z.union([
  z.object({ url: z.url({ protocol: /^https$/ }) }),
  z.object({ url: z.null(), state: z.string(), clientId: z.string(), corpId: z.string() }),
])

interface LoginProps {
  disabled: boolean
  onPending: (pending: boolean) => void
  onComplete: (twoFactor: boolean, recoveryAvailable?: boolean) => Promise<void>
}

interface DingTalkBridge {
  requestAuthCode: (options: {
    clientId: string
    corpId: string
    success: (result: { code: string }) => void
    fail: () => void
  }) => void
}

// 使用客户端提供的免登桥，不在包含密码输入框的页面执行远程脚本。
function dingTalkCode(bridge: DingTalkBridge, clientId: string, corpId: string) {
  return new Promise<string>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('免登超时')), 60_000)
    bridge.requestAuthCode({
      clientId,
      corpId,
      success: ({ code }) => {
        window.clearTimeout(timer)
        resolve(code)
      },
      fail: () => {
        window.clearTimeout(timer)
        reject(new Error('免登失败'))
      },
    })
  })
}

export default function EnterpriseLogin(props: LoginProps) {
  const available =
    installed &&
    window.location.protocol === 'https:' &&
    (!API_BASE_URL ||
      new URL(API_BASE_URL, window.location.origin).origin === window.location.origin)
  return available ? <EnterpriseLoginFlow {...props} /> : null
}

export function EnterpriseLoginFlow({ disabled, onPending, onComplete }: LoginProps) {
  const options = useQuery({
    queryKey: ['enterprise-login', 'options'],
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const result = await authClient.$fetch('/enterprise/options', { signal })
      return optionsSchema.safeParse(result.data).data ?? []
    },
  })
  async function complete(body: { state: string; code: string } | Record<string, never>) {
    const result = await authClient.$fetch('/enterprise/complete', { method: 'POST', body })
    const reply = z
      .union([
        z.object({ ok: z.literal(true) }),
        z.object({ twoFactorRedirect: z.literal(true), recoveryAvailable: z.boolean().optional() }),
      ])
      .parse(result.data)
    if ('twoFactorRedirect' in reply && reply.recoveryAvailable) {
      await onComplete(true, true)
      return
    }
    await onComplete('twoFactorRedirect' in reply)
  }

  const resume = useEffectEvent(async () => {
    const hash = window.location.hash
    if (hash !== '#enterprise-login' && hash !== '#enterprise-login-failed') {
      return
    }
    // 先清掉返回标志，避免刷新、重挂载或严格模式重复消费。
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.search,
    )
    if (hash === '#enterprise-login-failed') {
      toast.error(m.enterprise_identity_login_failed())
      return
    }
    onPending(true)
    try {
      await complete({})
    } catch {
      toast.error(m.enterprise_identity_login_failed())
    } finally {
      onPending(false)
    }
  })
  useEffect(() => {
    void resume()
  }, [])

  async function start(id: string, mode: 'web' | 'client') {
    onPending(true)
    try {
      const result = await authClient.$fetch('/enterprise/start', {
        method: 'POST',
        body: { id, mode },
      })
      const action = startSchema.parse(result.data)
      if (action.url !== null) {
        window.location.assign(action.url)
        return
      }
      const bridge = (window as Window & { dd?: DingTalkBridge }).dd
      if (!bridge?.requestAuthCode) {
        toast.error(m.enterprise_identity_login_unsupported())
        return
      }
      const code = await dingTalkCode(bridge, action.clientId, action.corpId)
      await complete({ state: action.state, code })
    } catch {
      toast.error(m.enterprise_identity_login_failed())
    } finally {
      onPending(false)
    }
  }

  if (!options.data?.length) {
    return null
  }
  return (
    <div className="grid gap-2">
      {options.data.map(({ id, platform, enterpriseId, web, client }) => {
        const label = names[platform]()
        const suffix =
          options.data.filter((item) => item.platform === platform).length > 1
            ? ' · ' + enterpriseId
            : ''
        return (
          <div key={id} className="grid gap-2">
            {web && (
              <Button
                type="button"
                variant="outline"
                className="h-11 rounded-lg"
                disabled={disabled}
                onClick={() => void start(id, 'web')}
              >
                <QrCode />
                <span className="truncate">
                  {m.enterprise_identity_login_web({ platform: label })}
                  {suffix}
                </span>
              </Button>
            )}
            {client && (
              <Button
                type="button"
                variant="outline"
                className="h-11 rounded-lg"
                disabled={disabled}
                onClick={() => void start(id, 'client')}
              >
                <Smartphone />
                <span className="truncate">
                  {m.enterprise_identity_login_client({ platform: label })}
                  {suffix}
                </span>
              </Button>
            )}
          </div>
        )
      })}
    </div>
  )
}
