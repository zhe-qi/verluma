import { API_BASE_URL } from '@/lib/api-base'
import { RpcNetworkError } from '@/lib/error-handler'
import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import { type ContractRouterClient } from '@orpc/contract'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'

import { type adminContract, type publicContract } from '@verluma/contract'

async function fetchRpc(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, credentials: 'include' })
  } catch (cause) {
    // 仅在 fetch 边界识别连接失败，保留主动取消的原始错误。
    if (cause instanceof TypeError && !init.signal?.aborted) {
      throw new RpcNetworkError('RPC fetch failed', { cause })
    }
    throw cause
  }
}

const rpcLink = new RPCLink({
  origin: API_BASE_URL || undefined,
  url: '/api/rpc/admin',
  fetch: fetchRpc,
})

export const orpcClient: ContractRouterClient<typeof adminContract> = createORPCClient(rpcLink)

export const orpc = createTanstackQueryUtils(orpcClient)

const publicRpcLink = new RPCLink({
  origin: API_BASE_URL || undefined,
  url: '/api/rpc/public',
  fetch: fetchRpc,
})

const orpcPublicClient: ContractRouterClient<typeof publicContract> =
  createORPCClient(publicRpcLink)

export const orpcPublic = createTanstackQueryUtils(orpcPublicClient)
