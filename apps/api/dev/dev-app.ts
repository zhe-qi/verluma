import { Effect } from 'effect'
import type { ViteHotContext } from 'vite/types/hot.js'

import { createAppRouters } from '#router'

import { createHttpApp, type CreateHttpAppOptions } from '../src/http/app.ts'

declare global {
  interface ImportMeta {
    readonly hot?: ViteHotContext
  }
}

interface HotData {
  update?: (createApp: typeof createDevApp) => void
  restart?: () => void
}

export type DevAppCustomizer = (app: Awaited<ReturnType<typeof createHttpApp>>) => Promise<void>

const createDevAppEffect = Effect.fn('createDevApp')(function* (
  options: Omit<CreateHttpAppOptions, 'routers'>,
  customize?: DevAppCustomizer,
) {
  const app = yield* Effect.tryPromise(() =>
    createHttpApp({ ...options, routers: createAppRouters() }),
  )
  if (customize) {
    yield* Effect.tryPromise(() => customize(app)).pipe(
      Effect.onError(() => Effect.tryPromise(() => app.close()).pipe(Effect.ignore)),
    )
  }
  yield* Effect.tryPromise(() => app.ready()).pipe(
    Effect.onError(() => Effect.tryPromise(() => app.close()).pipe(Effect.ignore)),
  )
  return app
})

export function createDevApp(
  options: Omit<CreateHttpAppOptions, 'routers'>,
  customize?: DevAppCustomizer,
) {
  return Effect.runPromise(createDevAppEffect(options, customize))
}

export function watchDevApp(update: (createApp: typeof createDevApp) => void, restart: () => void) {
  if (import.meta.hot) {
    const data = import.meta.hot.data as HotData
    data.update = update
    data.restart = restart
    import.meta.hot.on('vite:beforeFullReload', restart)
  }
}

if (import.meta.hot) {
  const data = import.meta.hot.data as HotData
  if (data.restart) {
    import.meta.hot.on('vite:beforeFullReload', data.restart)
  }
  import.meta.hot.accept((updated) => {
    if (typeof updated?.createDevApp === 'function') {
      data.update?.(updated.createDevApp)
    }
  })
}
