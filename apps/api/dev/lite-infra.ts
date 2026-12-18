import { access, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { PGlite } from '@electric-sql/pglite'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { type Context, Effect } from 'effect'

import type { createHttpApp } from '#http/app'
import { DbService } from '#infra/db.layer'
import { otelLayerEmpty } from '#infra/otel.layer'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { captchaLayerStub, hatchetLayerStub, redisLayerStub } from '#testing/stubs/index'
import { seedDatabase } from '@verluma/db/seed'

import type { CoreAppLayerOptions } from '../src/composition/layers.ts'
import { createLocalDevStorage } from './local-storage.ts'

const LITE_APP_ROLE = 'app_user'
const DEFAULT_LITE_PUBLIC_URL = 'http://localhost:3000'
const DEFAULT_LITE_ADMIN_ORIGIN = 'http://localhost:5173'
const DEFAULT_LITE_SECRET = 'dev-only-lite-secret-do-not-use-in-production-32'

export const LITE_DEMO_ADMIN_USERNAME = 'admin'
export const LITE_DEMO_ADMIN_PASSWORD = 'VerlumaAdmin!2026'

export function isLiteModeEnabled(
  source: Record<string, string | undefined> = process.env,
): boolean {
  return source.VERLUMA_DEV_LITE === '1' || source.VERLUMA_DEV_LITE === 'true'
}

export function resolveLiteDataDir(
  source: Record<string, string | undefined> = process.env,
): string {
  const configured = source.VERLUMA_DEV_LITE_DIR?.trim()
  return configured && configured.length > 0 ? configured : resolveWorkspacePath('.cache/dev-lite')
}

/**
 * 为无 Docker 轻量开发模式填充缺失的环境变量默认值：
 * - 严格拒绝 `NODE_ENV=production` 与独立 `APP_ROLE=worker`；
 * - 已有 `.env` 中的有效配置（例如 AI Provider / API Key / 自定义端口）一律保留不覆盖。
 */
export function applyLiteEnvDefaults(
  source: Record<string, string | undefined> = process.env,
): void {
  if (source.NODE_ENV === 'production') {
    throw new Error('pnpm dev:lite 仅限本地开发态使用，禁止在 NODE_ENV=production 下启动')
  }
  if (source.APP_ROLE === 'worker') {
    throw new Error('pnpm dev:lite 使用单进程 PGlite，不支持 APP_ROLE=worker，请使用 all 或 api')
  }

  const setIfMissing = (key: string, fallback: string) => {
    const current = source[key]
    if (current === undefined || current.trim().length === 0) {
      source[key] = fallback
    }
  }

  setIfMissing('NODE_ENV', 'development')
  setIfMissing('APP_ROLE', 'all')
  setIfMissing('APP_PUBLIC_URL', DEFAULT_LITE_PUBLIC_URL)
  setIfMissing('ADMIN_ORIGIN', DEFAULT_LITE_ADMIN_ORIGIN)
  setIfMissing('BETTER_AUTH_URL', source.APP_PUBLIC_URL ?? DEFAULT_LITE_PUBLIC_URL)
  setIfMissing('BETTER_AUTH_SECRET', DEFAULT_LITE_SECRET)
  setIfMissing('DATABASE_URL', 'postgres://lite:lite@127.0.0.1:5432/verluma_lite')
  setIfMissing('REDIS_URL', 'redis://127.0.0.1:6379/0')
  setIfMissing('S3_ENDPOINT', 'http://127.0.0.1:9000')
  setIfMissing('S3_BUCKET', 'verluma-lite')
  setIfMissing('S3_ACCESS_KEY_ID', 'lite')
  setIfMissing('S3_SECRET_ACCESS_KEY', 'lite')
  setIfMissing('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://127.0.0.1:4318')
  // dev:lite 始终接管 Captcha 与 Hatchet 为本地进程内实现，覆盖已有 .env 中的容器提供方配置。
  source.CAPTCHA_PROVIDER = 'stub'
  source.HATCHET_PROVIDER = 'stub'
  source.HATCHET_DASHBOARD_URL = ''
}

async function ensureLiteAppRole(pg: PGlite): Promise<void> {
  await pg.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LITE_APP_ROLE}') THEN
        CREATE ROLE "${LITE_APP_ROLE}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN;
      END IF;
    END
    $$;
    GRANT USAGE ON SCHEMA public TO "${LITE_APP_ROLE}";
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${LITE_APP_ROLE}";
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${LITE_APP_ROLE}";
  `)
}

async function hasSeededUsers(pg: PGlite): Promise<boolean> {
  const result = await pg.query<{ readonly seeded: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM "user" LIMIT 1) AS seeded',
  )
  return result.rows[0]?.seeded === true
}

async function loadOptionalAiQuotaContext(): Promise<Context.Context<never> | undefined> {
  const quotaPath = resolveWorkspacePath('apps/api/src/infra/ai-quota.ts')
  try {
    await access(quotaPath)
  } catch {
    // 派生模板可能裁剪了可选 `ai` 模块，此时无需注入 AI 配额后端。
    return undefined
  }
  // 使用绝对 file URL + @vite-ignore：既避免 Vite import-analysis 告警，也在裁剪 `ai` 模块后保持静态类型检查通过。
  const mod = (await import(/* @vite-ignore */ pathToFileURL(quotaPath).href)) as {
    readonly createInMemoryAiQuotaContext?: () => Context.Context<never>
  }
  return mod.createInMemoryAiQuotaContext?.()
}

export interface LiteInfraBundle {
  readonly dataDir: string
  readonly seededOnBoot: boolean
  readonly layerOptions: Omit<CoreAppLayerOptions, 'health'>
  readonly registerHttpRoutes: (app: Awaited<ReturnType<typeof createHttpApp>>) => Promise<void>
}

export interface AcquireLiteInfraOptions {
  readonly dataDir?: string
  readonly getPublicUrl: () => string
  readonly signingSecret: string
  /** 是否在空库时灌入 90 天演示数据，默认 `true`。 */
  readonly includeDemoData?: boolean
}

/**
 * 在 Effect `Scope` 内初始化无 Docker 轻量开发基础设施：
 * - 持久化 PGlite + 真实迁移链 + 非特权角色 `app_user` + 首次幂等演示种子；
 * - 内存对称 `RedisService` / `HatchetService` / `CaptchaService` + 空 OTel 导出器；
 * - 本地磁盘 `StorageService`（`jose` 预签名 + `/_dev/storage/*` Fastify 开发路由）；
 * - 若安装可选 `ai` 模块则注入进程内 AI 配额后端。
 */
export const acquireLiteInfra = Effect.fn('acquireLiteInfra')(function* (
  options: AcquireLiteInfraOptions,
) {
  const dataDir = options.dataDir ?? resolveLiteDataDir()
  const pgliteDir = join(dataDir, 'pglite')
  const storageDir = join(dataDir, 'storage')
  const migrationsFolder = resolveWorkspacePath('libs/db/migrations')

  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dataDir, { recursive: true })
      // 仅认领空目录，避免普通启动把已有业务目录自动授权给 --reset。
      if ((await readdir(dataDir)).length === 0) {
        await writeFile(join(dataDir, '.verluma-dev-lite'), '', { flag: 'wx' })
      }
      await Promise.all([
        mkdir(pgliteDir, { recursive: true }),
        mkdir(storageDir, { recursive: true }),
      ])
    },
    catch: (cause) =>
      new Error(
        `初始化 dev:lite 本地数据目录失败：${cause instanceof Error ? cause.message : String(cause)}`,
        {
          cause,
        },
      ),
  })

  const pg = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => PGlite.create({ extensions: { pg_trgm }, dataDir: pgliteDir }),
      catch: (cause) =>
        new Error(
          `启动本地 PGlite 失败（若已有另一个 dev:lite 进程正在运行，请先关闭或通过 VERLUMA_DEV_LITE_DIR 指定独立目录）：${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        ),
    }),
    (instance) =>
      Effect.tryPromise({
        try: () => instance.close(),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  )

  const seededOnBoot = yield* Effect.tryPromise({
    try: async () => {
      const drizzleDb = drizzle({ client: pg })
      await migrate(drizzleDb, { migrationsFolder })
      await ensureLiteAppRole(pg)
      const alreadySeeded = await hasSeededUsers(pg)
      if (!alreadySeeded) {
        await seedDatabase(drizzleDb, {
          includeDemoData: options.includeDemoData ?? true,
          includeDemoAccounts: true,
        })
        return true
      }
      return false
    },
    catch: (cause) =>
      new Error(
        `执行 dev:lite 数据库迁移或种子初始化失败：${cause instanceof Error ? cause.message : String(cause)}`,
        {
          cause,
        },
      ),
  })

  const extraContext = yield* Effect.tryPromise({
    try: () => loadOptionalAiQuotaContext(),
    catch: (cause) =>
      new Error(
        `加载 dev:lite 可选 AI 配额后端失败：${cause instanceof Error ? cause.message : String(cause)}`,
        {
          cause,
        },
      ),
  })

  const localStorage = createLocalDevStorage({
    rootDir: storageDir,
    getPublicUrl: options.getPublicUrl,
    signingSecret: options.signingSecret,
  })

  const layerOptions: Omit<CoreAppLayerOptions, 'health'> = {
    dbLayer: DbService.layerPglite(pg, { defaultLocalRole: LITE_APP_ROLE }),
    redisLayer: redisLayerStub(),
    otelLayer: otelLayerEmpty,
    hatchetLayer: hatchetLayerStub(),
    captchaLayer: captchaLayerStub(),
    storageLayer: localStorage.layer,
    ...(extraContext ? { extraContext } : {}),
  }

  return {
    dataDir,
    seededOnBoot,
    layerOptions,
    registerHttpRoutes: localStorage.registerRoutes,
  } satisfies LiteInfraBundle
})
