import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { sql } from 'drizzle-orm'
import { Effect, Exit, ManagedRuntime, Scope } from 'effect'
import { afterEach, describe, expect, it } from 'vitest'

import { DbService } from '#infra/db.layer'
import { parseEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { RedisService } from '#infra/redis.layer'

import { buildCoreAppLayer } from '../src/composition/layers.ts'
import { acquireLiteInfra, applyLiteEnvDefaults } from './lite-infra.ts'

describe('dev:lite 无 Docker 轻量开发基础设施', () => {
  const tempDirs: string[] = []

  const makeTempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-dev-lite-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('applyLiteEnvDefaults 零配置可补齐开发默认值、保留已有覆盖并拒绝 production/worker', () => {
    const empty: Record<string, string | undefined> = {
      APP_PORT: '3100',
      APP_ROLE: 'all',
      VERLUMA_TRANSFER_BUDGET: 'invalid',
      STATE_PROVIDER: 'postgres',
      HATCHET_PROVIDER: 'real',
      HATCHET_DASHBOARD_URL: 'http://localhost:8888',
      CAPTCHA_PROVIDER: 'cap',
    }
    applyLiteEnvDefaults(empty)
    const parsed = parseEnv(empty)
    expect(parsed.NODE_ENV).toBe('development')
    expect(parsed.APP_ROLE).toBe('api')
    expect(empty.VERLUMA_TRANSFER_BUDGET).toBeUndefined()
    expect(parsed.STATE_PROVIDER).toBe('redis')
    expect(parsed.APP_PORT).toBe(3100)
    expect(parsed.CAPTCHA_PROVIDER).toBe('stub')
    expect(parsed.HATCHET_PROVIDER).toBe('stub')
    expect(parsed.HATCHET_CLIENT_TOKEN).toBe('')
    expect(parsed).not.toHaveProperty('HATCHET_DASHBOARD_URL')

    expect(() => applyLiteEnvDefaults({ NODE_ENV: 'production' })).toThrow(/NODE_ENV=production/)
    expect(() => applyLiteEnvDefaults({ APP_ROLE: 'worker' })).toThrow(/APP_ROLE=worker/)
  })

  it('buildCoreAppLayer 在生产环境拒绝任何开发或测试替代 Layer 注入', () => {
    const prodEnv = parseEnv({
      NODE_ENV: 'production',
      APP_PUBLIC_URL: 'https://api.example.com',
      ADMIN_ORIGIN: 'https://admin.example.com',
      DATABASE_URL: 'postgres://app:pass@db.example.com:5432/verluma',
      REDIS_URL: 'redis://redis.example.com:6379/0',
      BETTER_AUTH_SECRET: 'prod-only-super-secret-value-at-least-32-chars',
      BETTER_AUTH_URL: 'https://api.example.com',
      S3_ENDPOINT: 'https://s3.example.com',
      S3_BUCKET: 'verluma-prod',
      S3_ACCESS_KEY_ID: 'ak',
      S3_SECRET_ACCESS_KEY: 'sk',
      CAPTCHA_PROVIDER: 'cap',
      HATCHET_PROVIDER: 'real',
      HATCHET_CLIENT_TOKEN: 'hatchet-token',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com',
    })

    expect(() =>
      buildCoreAppLayer(prodEnv, {
        extraContext: undefined,
        otelLayer: undefined,
      }),
    ).not.toThrow()

    expect(() =>
      buildCoreAppLayer(prodEnv, {
        otelLayer: undefined,
        hatchetLayer: {} as never,
      }),
    ).toThrow(/生产环境禁止注入/)
  })

  it('acquireLiteInfra 持久化 PGlite、以非特权角色运行并在二次启动时保留数据不重复灌种', async () => {
    const dataDir = await makeTempDir()
    const envSource: Record<string, string | undefined> = {}
    applyLiteEnvDefaults(envSource)
    const env = parseEnv(envSource)

    // 首次启动：自动迁移 + 创建非特权角色 + 灌入种子
    const firstScope = await Effect.runPromise(Scope.make())
    try {
      const bundle = await Effect.runPromise(
        acquireLiteInfra({
          dataDir,
          getPublicUrl: () => env.APP_PUBLIC_URL,
          signingSecret: env.BETTER_AUTH_SECRET,
          includeDemoData: false,
        }).pipe(Scope.provide(firstScope)),
      )
      expect(bundle.seededOnBoot).toBe(true)

      const runtime = ManagedRuntime.make(buildCoreAppLayer(env, bundle.layerOptions))
      try {
        const engine = await runtime.runPromise(Effect.service(HatchetService))
        expect(engine.outboxDeliveryEnabled).toBe(false)
        const snapshot = await runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* DbService
            const redis = yield* RedisService
            const roleRows = yield* db.withTransaction(
              db.executeRows<{ readonly current_user: string }>(sql`SELECT current_user`),
            )
            const adminRows = yield* db.executeRows<{ readonly username: string }>(
              sql`SELECT username FROM "user" WHERE username = 'admin'`,
            )
            const pong = yield* redis.ping
            return {
              role: roleRows[0]?.current_user,
              admin: adminRows[0]?.username,
              pong,
            }
          }),
        )
        expect(snapshot).toEqual({
          role: 'app_user',
          admin: 'admin',
          pong: 'PONG',
        })
      } finally {
        await runtime.dispose()
      }
    } finally {
      await Effect.runPromise(Scope.close(firstScope, Exit.void))
    }

    // 二次启动打开同一目录：复用持久化数据且不再重复灌种
    const secondScope = await Effect.runPromise(Scope.make())
    try {
      const bundle = await Effect.runPromise(
        acquireLiteInfra({
          dataDir,
          getPublicUrl: () => env.APP_PUBLIC_URL,
          signingSecret: env.BETTER_AUTH_SECRET,
          includeDemoData: false,
        }).pipe(Scope.provide(secondScope)),
      )
      expect(bundle.seededOnBoot).toBe(false)
    } finally {
      await Effect.runPromise(Scope.close(secondScope, Exit.void))
    }
  }, 30_000)
})
