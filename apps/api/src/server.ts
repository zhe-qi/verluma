import { Effect } from 'effect'

import { createAppRouters } from '#router'

import { runServer, type HttpStarter } from './composition/server.ts'
import { createHttpApp } from './http/app.ts'

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause))

const listenHttpEffect = Effect.fn('listenHttp')(function* (options: Parameters<HttpStarter>[0]) {
  const app = yield* Effect.tryPromise({
    try: () => createHttpApp({ ...options, routers: createAppRouters() }),
    catch: toError,
  })
  yield* Effect.tryPromise({
    try: () => app.listen({ port: options.env.APP_PORT, host: options.env.APP_HOST }),
    catch: toError,
  }).pipe(Effect.onError(() => Effect.tryPromise(() => app.close()).pipe(Effect.ignore)))
  return () => app.close()
})

const listenHttp: HttpStarter = (options) => Effect.runPromise(listenHttpEffect(options))

const main = Effect.tryPromise({
  try: () => runServer(listenHttp),
  catch: toError,
}).pipe(Effect.when(Effect.sync(() => import.meta.main)))

void Effect.runPromise(main)
