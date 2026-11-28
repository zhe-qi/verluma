import type { ViteHotContext } from 'vite/types/hot.js'

import { createAppRouters } from '#router'

import { createHttpApp, type CreateHttpAppOptions } from './app.ts'

declare global {
  interface ImportMeta {
    readonly hot?: ViteHotContext
  }
}

interface HotData {
  update?: (createApp: typeof createDevApp) => void
  restart?: () => void
}

export async function createDevApp(options: Omit<CreateHttpAppOptions, 'routers'>) {
  const app = await createHttpApp({ ...options, routers: createAppRouters() })
  try {
    await app.ready()
    return app
  } catch (error) {
    await app.close()
    throw error
  }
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
