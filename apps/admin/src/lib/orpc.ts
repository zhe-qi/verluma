import { API_BASE_URL } from '@/lib/api-base'
import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import { type ContractRouterClient } from '@orpc/contract'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'

import { type adminContract, type publicContract } from '@verluma/contract'

const rpcLink = new RPCLink({
  origin: API_BASE_URL || undefined,
  url: '/api/rpc/admin',
  fetch: (input, init) =>
    fetch(input, {
      ...init,
      credentials: 'include',
    }),
})

export const orpcClient: ContractRouterClient<typeof adminContract> = createORPCClient(rpcLink)

export const orpc = createTanstackQueryUtils(orpcClient)

const publicRpcLink = new RPCLink({
  origin: API_BASE_URL || undefined,
  url: '/api/rpc/public',
  fetch: (input, init) =>
    fetch(input, {
      ...init,
      credentials: 'include',
    }),
})

const orpcPublicClient: ContractRouterClient<typeof publicContract> =
  createORPCClient(publicRpcLink)

export const orpcPublic = createTanstackQueryUtils(orpcPublicClient)
