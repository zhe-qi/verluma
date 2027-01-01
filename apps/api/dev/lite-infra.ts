import { access, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { PGlite } from '@electric-sql/pglite'
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist'
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { type Context, Effect, Layer } from 'effect'

import type { createHttpApp } from '#http/app'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { buildLiteOtelLayer } from '#infra/otel.layer'
import { appError } from '#shared/errors'
import { resolveWorkspacePath } from '#shared/workspace-path'
import { captchaLayerStub, redisLayerStub } from '#testing/stubs/index'
import { seedDatabase } from '@verluma/db/seed'

import type { CoreAppLayerOptions } from '../src/composition/layers.ts'
import { createLocalDevStorage } from './local-storage.ts'

const LITE_APP_ROLE = 'app_user'
const DEFAULT_LITE_PUBLIC_URL = 'http://localhost:3000'
const DEFAULT_LITE_ADMIN_ORIGIN = 'http://localhost:5173'
const DEFAULT_LITE_SECRET = 'dev-only-lite-secret-do-not-use-in-production-32'

export function resolveLiteDataDir(
  source: Record<string, string | undefined> = process.env,
): string {
  const configured = source.VERLUMA_DEV_LITE_DIR?.trim()
  return configured && configured.length > 0 ? configured : resolveWorkspacePath('.cache/dev-lite')
}

/**
 * 为无 Docker 轻量开发模式填充缺失的环境变量默认值：
 * - 严格拒绝 `NODE_ENV=production` 与独立 `APP_ROLE=worker`；
 * - 保留模型和端口等配置，覆盖运行角色和外部服务配置。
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
  source.APP_ROLE = 'api'
  source.STATE_PROVIDER = 'redis'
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
  // 忽略完整开发环境的任务预算和引擎配置，避免接收无法执行的文件任务。
  delete source.VERLUMA_TRANSFER_BUDGET
  source.CAPTCHA_PROVIDER = 'stub'
  source.HATCHET_PROVIDER = 'stub'
  source.HATCHET_CLIENT_TOKEN = ''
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
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${LITE_APP_ROLE}";
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${LITE_APP_ROLE}";
  `)
}

async function hasSeededUsers(pg: PGlite): Promise<boolean> {
  const result = await pg.query<{ readonly seeded: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM "user" LIMIT 1) AS seeded',
  )
  return result.rows[0]?.seeded === true
}

async function loadOptionalAiQuotaContext(): Promise<Context.Context<never> | undefined> {
  const quotaPath = resolveWorkspacePath('apps/api/src/infra/ai/quota.ts')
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
 * - 内存 `RedisService` / `CaptchaService`（禁用工作流） + 可选进程内 OTel 处理器；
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
      try: () => PGlite.create({ extensions: { btree_gist, pg_trgm }, dataDir: pgliteDir }),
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
      await ensureLiteAppRole(pg)
      await migrate(drizzleDb, { migrationsFolder })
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
    otelLayer: buildLiteOtelLayer(),
    captchaLayer: captchaLayerStub(),
    hatchetLayer: Layer.succeed(HatchetService, {
      outboxDeliveryEnabled: false,
      runState: () => Effect.succeed('unknown'),
      cancelRun: () => Effect.succeed(false),
      runNoWait: () =>
        Effect.fail(
          appError('INTERNAL_SERVER_ERROR', undefined, {
            message: '轻量模式不执行后台任务，请使用 pnpm dev',
          }),
        ),
      startWorker: () => Effect.die(new Error('轻量模式禁止启动 Worker')),
    }),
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
