import { authClient } from '@/lib/auth-client'
import { z } from 'zod'

export const consentList = z.array(
  z.object({ id: z.string(), clientId: z.string(), scopes: z.array(z.string()) }),
)

export async function oauthRequest(
  path: 'public-client-prelogin' | 'get-consents' | 'consent' | 'delete-consent',
  body?: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const { data, error } = await authClient.$fetch<unknown>('/oauth2/' + path, {
    ...(body ? { method: 'POST', body } : { method: 'GET' }),
    cache: 'no-store',
    redirect: 'error',
    ...(signal && { signal }),
  })
  if (error) {
    if (error.status === 404 && path === 'get-consents') {
      return []
    }
    throw new Error(error.status === 401 || error.status === 403 ? 'reauth' : 'invalid')
  }
  return data
}

export function changedScopes(previous: readonly string[], requested: readonly string[]) {
  return [...new Set([...requested, ...previous])].map((scope) => ({
    scope,
    change: !requested.includes(scope) ? 'removed' : previous.includes(scope) ? 'kept' : 'added',
  }))
}

export function signedRequest(search: string) {
  const query = new URLSearchParams(search)
  const signed = query.getAll('ba_param')
  const clientId = query.get('client_id')
  const scope = query.get('scope')
  if (
    !query.has('sig') ||
    !clientId ||
    !scope ||
    ['client_id', 'scope', 'redirect_uri', 'resource'].some(
      (k) => !signed.includes(k) || query.getAll(k).length !== 1,
    )
  ) {
    throw new Error('invalid')
  }
  return { clientId, requested: scope.split(' '), oauth_query: query.toString() }
}
