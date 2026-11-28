import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { createAppRouters } from '#router'

import { runServer, type HttpStarter } from './composition/server.ts'
import { createHttpApp } from './http/app.ts'

const listenHttp: HttpStarter = async (options) => {
  const app = await createHttpApp({ ...options, routers: createAppRouters() })
  try {
    await app.listen({ port: options.env.APP_PORT, host: options.env.APP_HOST })
  } catch (error) {
    await app.close()
    throw error
  }
  return () => app.close()
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  void runServer(listenHttp)
}
