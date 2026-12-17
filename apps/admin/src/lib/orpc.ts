import { API_BASE_URL } from '@/lib/api-base'
import { RpcNetworkError } from '@/lib/error-handler'
import { cachedProof, promptStepUp } from '@/lib/step-up'
import { useAuthStore } from '@/stores/auth-store'
import { createORPCClient, ORPCError } from '@orpc/client'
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

const rpcLink = new RPCLink<{ proof?: string }>({
  headers: ({ context }) => (context.proof ? { 'x-verluma-step-up': context.proof } : {}),
  interceptors: [
    async (options) => {
      const path = options.path.join('.')
      const send = (proof?: string) =>
        options.next({
          ...options,
          context: proof ? { ...options.context, proof } : options.context,
        })
      try {
        return await send(cachedProof(path))
      } catch (error) {
        if (
          error instanceof ORPCError &&
          error.code === 'TWO_FACTOR_REQUIRED' &&
          path !== 'auth.me'
        ) {
          // 在线变更角色后立即切换到绑定流程，原写操作由用户重新提交。
          const me = await orpcClient.auth.me()
          if (useAuthStore.getState().auth.user?.id === me.user.id) {
            useAuthStore.getState().auth.setProfile(me)
          }
          throw error
        }
        // 仅在服务端明确表示业务尚未执行时重发一次，网络错误绝不自动重放。
        const proof = await promptStepUp(error, path, options.signal)
        options.signal?.throwIfAborted()
        return send(proof)
      }
    },
  ],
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

export const orpcPublic = createTanstackQueryUtils(orpcPublicClient, { prefix: 'public' })
