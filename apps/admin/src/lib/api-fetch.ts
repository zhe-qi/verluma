import { RpcNetworkError } from '@/lib/error-handler'

export async function fetchRpc(url: string, init: RequestInit): Promise<Response> {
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
