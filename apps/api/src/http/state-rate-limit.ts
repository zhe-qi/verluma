import { callbackify } from 'node:util'

import type { FastifyRateLimitStore, FastifyRateLimitStoreCtor } from '@fastify/rate-limit'

import type { PostgresState } from '#infra/postgres-state'

type Callback = Parameters<FastifyRateLimitStore['incr']>[1]

/** Fastify 为带独立配置的路由调用 child，默认规则共享一个窗口。 */
export function stateRateStore(run: PostgresState['rateLimit']): FastifyRateLimitStoreCtor {
  const invoke = callbackify(async (key: string, ms: number, action: 'read' | 'incr' | 'decr') => {
    try {
      return await run(key, ms, action)
    } catch {
      throw new Error('请求限流状态不可用')
    }
  })
  return class Store implements FastifyRateLimitStore {
    prefix = ''
    child(options: Parameters<FastifyRateLimitStore['child']>[0]) {
      const child = new Store()
      // 插件在运行时传递合并后的选项，routeInfo 未包含在当前声明中。
      const route = 'routeInfo' in options ? options.routeInfo : options
      if (!route || typeof route !== 'object') {
        throw new Error('路由限流配置无效')
      }
      child.prefix = JSON.stringify([
        'method' in route ? route.method : null,
        'url' in route ? route.url : null,
      ])
      return child
    }
    perform(key: string, cb: Callback, ms: number, action: 'read' | 'incr' | 'decr') {
      invoke(this.prefix + key, ms, action, cb)
    }
    incr(key: string, cb: Callback, ms: number) {
      this.perform(key, cb, ms, 'incr')
    }
    read(key: string, cb: Callback, ms: number) {
      this.perform(key, cb, ms, 'read')
    }
    decr(key: string, cb: Callback, ms: number) {
      this.perform(key, cb, ms, 'decr')
    }
  }
}
