import { Effect } from 'effect'

import type { BlindWatermarkTile } from '@verluma/contract'
import { createScreenTileRenderer } from '@verluma/watermark-wasm'

type Options = {
  secret: string
  enableDarkMode?: boolean
}

/** 每份配置拥有独立缓存。重新装配密钥后，只会签发新密钥对应的图块。 */
export function createBlindTileRenderer({ secret, enableDarkMode = false }: Options) {
  if (!secret) {
    return (_payloadId: number) => Effect.succeed(null)
  }
  const render = createScreenTileRenderer(secret, enableDarkMode)
  const cache = new Map<number, Promise<BlindWatermarkTile>>()
  return (payloadId: number) =>
    Effect.tryPromise({
      try: () => {
        const hit = cache.get(payloadId)
        if (hit) {
          cache.delete(payloadId)
          cache.set(payloadId, hit)
          return hit
        }
        // 同一载荷并发签发复用正在生成的图块；失败后允许重试。
        const pending = render(payloadId).catch((error: unknown) => {
          if (cache.get(payloadId) === pending) {
            cache.delete(payloadId)
          }
          throw error
        })
        cache.set(payloadId, pending)
        if (cache.size > 256) {
          cache.delete(cache.keys().next().value!)
        }
        return pending
      },
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          `生成盲水印图块失败（payloadId=${payloadId}），降级为仅下发明水印`,
          cause,
        ).pipe(Effect.as(null)),
      ),
    )
}
