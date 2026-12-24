import { Button } from '@/components/ui/button'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { z } from 'zod'

import { AuthLayout } from '../auth-layout'
import { changedScopes, consentList, oauthRequest, signedRequest } from './api'
import { scopeLabel } from './scope'

const clientInfo = z.object({ client_id: z.string(), client_name: z.string().min(1) })
const destination = z.object({ redirect: z.literal(true), url: z.url() })

export function OAuthConsent() {
  const key = useLocation({ select: (location) => location.state.__TSR_key })
  const info = useQuery({
    queryKey: ['oauth-consent', key],
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      // 保留签名和重复参数。客户端名称来自服务端，未验证的地址栏参数不用于展示或决定回调。
      const params = signedRequest(window.location.search)
      const client = clientInfo.parse(
        await oauthRequest(
          'public-client-prelogin',
          {
            client_id: params.clientId,
            oauth_query: params.oauth_query,
          },
          signal,
        ),
      )
      if (client.client_id !== params.clientId) {
        throw new Error('invalid')
      }
      const [profile, grants] = await Promise.all([
        orpcClient.auth.me(undefined, { signal }),
        oauthRequest('get-consents', undefined, signal),
      ])
      const previous = consentList
        .parse(grants)
        .find((grant) => grant.clientId === client.client_id)
      return {
        name: client.client_name,
        account: profile.user.username,
        oauth_query: params.oauth_query,
        changes: changedScopes(previous?.scopes ?? [], params.requested),
      }
    },
  })
  const decision = useMutation({
    mutationFn: async (accept: boolean) => {
      if (!info.data) {
        throw new Error('invalid')
      }
      // 登录和授权回调统一交给 Better Auth 客户端的重定向插件。
      destination.parse(
        await oauthRequest('consent', { accept, oauth_query: info.data.oauth_query }),
      )
    },
    retry: false,
  })
  const error = decision.error ?? info.error
  const data = info.data
  return (
    <AuthLayout>
      <h1 className="text-2xl font-semibold tracking-tight">{m.oauth_title()}</h1>
      {error ? (
        <div className="mt-4 space-y-4" role="alert">
          <p>{error.message === 'reauth' ? m.oauth_expired() : m.oauth_invalid()}</p>
          {error.message === 'reauth' && (
            <Button onClick={() => window.location.replace('/sign-in' + window.location.search)}>
              {m.oauth_sign_in()}
            </Button>
          )}
        </div>
      ) : !data ? (
        <p role="status" className="text-muted-foreground mt-4">
          {m.oauth_loading()}
        </p>
      ) : (
        <>
          <p className="mt-3 text-sm leading-6 wrap-anywhere">
            {m.oauth_intro({ client: data.name, account: data.account })}
          </p>
          <ul className="my-5 divide-y rounded-xl border px-4">
            {data.changes.map(({ scope, change }) => (
              <li key={scope} className="flex items-center justify-between gap-3 py-3 text-sm">
                <span
                  className={
                    change === 'removed' ? 'text-muted-foreground line-through' : undefined
                  }
                >
                  {scopeLabel(scope)}
                </span>
                <span
                  className={
                    change === 'removed'
                      ? 'text-destructive text-xs whitespace-nowrap'
                      : 'text-muted-foreground text-xs whitespace-nowrap'
                  }
                >
                  {change === 'removed'
                    ? m.oauth_removed()
                    : change === 'kept'
                      ? m.oauth_kept()
                      : m.oauth_added()}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground text-xs leading-5">{m.oauth_help()}</p>
          <div className="mt-6 flex flex-wrap gap-2">
            <Button disabled={decision.isPending} onClick={() => decision.mutate(true)}>
              {m.oauth_accept()}
            </Button>
            <Button
              variant="outline"
              disabled={decision.isPending}
              onClick={() => decision.mutate(false)}
            >
              {m.oauth_cancel()}
            </Button>
          </div>
        </>
      )}
    </AuthLayout>
  )
}
