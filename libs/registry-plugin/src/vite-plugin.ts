import { resolve, sep } from 'node:path'

import { type Logger, type Plugin } from 'vite'

import {
  bindingRoots,
  RegistryValidationError,
  registrySourcePaths,
  syncRegistries,
} from './generate.ts'

/** 在构建和切片结构变化时更新工作区注册表。 */
export function verlumaRegistryPlugin(options?: { readonly rootDir?: string }): Plugin {
  const rootDir = resolve(options?.rootDir ?? resolve(import.meta.dirname, '../../..'))
  const scopesPath = resolve(rootDir, registrySourcePaths.scopes)
  const slicePaths = [
    registrySourcePaths.domains,
    registrySourcePaths.features,
    registrySourcePaths.plugins,
    registrySourcePaths.schema,
    ...Object.values(bindingRoots),
  ].map((path) => resolve(rootDir, path))
  let logger: Logger | undefined
  let isServe = false
  let inFlight: Promise<void> | undefined
  let rerun = false

  function isWatchedSource(filePath: string): boolean {
    const file = resolve(filePath)
    return (
      !file.endsWith('.gen.ts') &&
      (file === scopesPath || slicePaths.some((dir) => file === dir || file.startsWith(dir + sep)))
    )
  }

  function takeRerun(): boolean {
    const pending = rerun
    rerun = false
    return pending
  }

  async function runSync(): Promise<void> {
    try {
      const result = await syncRegistries({ rootDir })
      if (result.changedFiles.length > 0) {
        logger?.info(`已更新注册表：${result.changedFiles.join('、')}`)
      }
    } catch (error) {
      if (takeRerun()) {
        return runSync()
      }
      throw error
    }
    if (takeRerun()) {
      return runSync()
    }
  }

  function requestSync(): Promise<void> {
    if (inFlight !== undefined) {
      rerun = true
      return inFlight
    }
    inFlight = runSync().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  return {
    name: 'verluma-registry',
    configResolved(config) {
      isServe = config.command === 'serve'
      logger = config.logger
    },
    async buildStart() {
      try {
        await requestSync()
      } catch (error) {
        // 开发态重命名或编辑切片到一半时保持进程存活，待目录结构合法后由监听自动恢复。
        if (isServe && error instanceof RegistryValidationError) {
          logger?.error(error.message)
          return
        }
        throw error
      }
    },
    async hotUpdate(ctx) {
      if (!isWatchedSource(ctx.file)) {
        return
      }
      try {
        await requestSync()
      } catch (error) {
        if (error instanceof RegistryValidationError) {
          logger?.error(error.message)
          // 布局尚未合法时拦截提前触发的 HMR/重启，避免开发进程中途退出。
          return []
        }
        throw error
      }
    },
    configureServer(server) {
      logger = server.config.logger
      let watchedRun: Promise<void> | undefined
      server.watcher.on('all', (event, path) => {
        const file = resolve(path)
        const structureChanged =
          event === 'add' || event === 'unlink' || event === 'addDir' || event === 'unlinkDir'
        const isSlicePath = slicePaths.some((dir) => file === dir || file.startsWith(dir + sep))
        if (
          file.endsWith('.gen.ts') ||
          (file !== scopesPath &&
            !(structureChanged && isSlicePath) &&
            !(
              event === 'change' &&
              isSlicePath &&
              /(?:(?:module|permissions|comments|ai|agent)\.ts|SKILL\.md)$/.test(file)
            ))
        ) {
          return
        }

        const run = requestSync()
        if (watchedRun !== run) {
          watchedRun = run
          void run.catch((error: unknown) => {
            server.config.logger.error(error instanceof Error ? error.message : String(error))
          })
        }
      })
      server.watcher.add([scopesPath, ...slicePaths])
    },
  }
}
