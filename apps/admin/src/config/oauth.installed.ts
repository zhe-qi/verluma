import { oauthProviderClient } from '@better-auth/oauth-provider/client'
import { lazy } from 'react'

export const oauthPlugins = [oauthProviderClient()] as const
export const AuthorizedClients = lazy(() => import('@/features/auth/oauth/authorized-clients'))

export function isOAuthLogin() {
  if (typeof window === 'undefined' || window.location.pathname !== '/sign-in') {
    return false
  }
  const query = new URLSearchParams(window.location.search)
  return query.has('sig') && query.has('ba_param') && query.has('client_id')
}
