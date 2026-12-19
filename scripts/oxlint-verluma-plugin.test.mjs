import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { loadAuthenticatedContractNames } from './oxlint-verluma-plugin.mjs'

async function lintDiagnostics(filename, examples) {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-lint-'))
  const file = join(dir, filename)
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, examples.map(([code]) => code).join('\n'))
    const cli = fileURLToPath(import.meta.resolve('vite-plus/bin'))
    const result = spawnSync(
      process.execPath,
      [cli, 'lint', '-c', '.oxlintrc.json', '-f', 'json', file],
      {
        cwd: dirname(import.meta.dirname),
        encoding: 'utf8',
      },
    )
    const { diagnostics } = JSON.parse(result.stdout)
    const actual = diagnostics.map(({ labels, code, severity }) => [
      labels[0].span.line,
      code,
      severity,
    ])
    return { status: result.status, diagnostics: actual.sort(([a], [b]) => a - b) }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function expectedDiagnostics(examples) {
  return {
    status: 1,
    diagnostics: examples.flatMap(([, rule, severity = 'error'], index) =>
      rule ? [[index + 1, rule, severity]] : [],
    ),
  }
}

it('项目 lint 拦截静默吞错和原样重抛，允许恢复、诊断和有理由的单行例外', async () => {
  const emptyCatch = 'verluma(no-empty-catch)'
  const examples = [
    ['export function probe(run, report, promise, fallback, method) {'],
    ['try { run() } catch {}', emptyCatch],
    ['try { run() } catch { /* 忽略 */ }', emptyCatch],
    ['try { run() } catch { return }', emptyCatch],
    ['promise.catch(() => {})', emptyCatch],
    ['promise.catch(() => undefined)', emptyCatch],
    ["promise['catch'](function () { return undefined })", emptyCatch],
    ['promise?.catch(() => void 0)', emptyCatch],
    ['try { run() } catch (error) { throw error }', 'eslint(no-useless-catch)'],
    ['try { run() } catch { return undefined }'],
    ['try { run() } catch (error) { report(error) }'],
    ['promise.catch()', 'promise(valid-params)', 'warning'],
    ['promise.catch(() => fallback)'],
    ['promise.catch((error) => void report(error))'],
    ['promise[method](() => undefined)'],
    ['// oxlint-disable-next-line verluma/no-empty-catch -- 上层另行观察同一个 Promise。'],
    ['promise.catch(() => undefined)'],
    ['}'],
  ]
  expect(await lintDiagnostics('callbacks.mjs', examples)).toEqual(expectedDiagnostics(examples))
})

it('项目 lint 拦截缺少有效 where 写法的 Drizzle 更新和删除', async () => {
  const missingWhere = 'verluma(require-drizzle-write-where)'
  const examples = [
    ['import { drizzle as connect } from "drizzle-orm/postgres-js"'],
    ['import { users } from "@verluma/db/schema"'],
    ['import { DbService, type DbServiceShape } from "#infra/db.layer"'],
    ['import type { PgAsyncDatabase as SeedDb } from "drizzle-orm/pg-core"'],
    ['export function* probe(client, predicate, patch, subquery) {'],
    ['const db = connect({ client })'],
    ['const service = yield* DbService'],
    ['yield* service.use((d) => d.update(users).set(patch).returning())', missingWhere],
    ['yield* service.use((d) => d.delete(users).returning())', missingWhere],
    ['yield* service.use((d) => d.update(users).set(patch).where(predicate).returning())'],
    ['yield* service.use((d) => d.delete(users).where(predicate).returning())'],
    ['yield db.transaction((tx) => tx.update(users).set(patch))', missingWhere],
    ['yield db.with(subquery).delete(users)', missingWhere],
    ['yield db.delete(users).where()', missingWhere],
    ['yield db.delete(users).where(undefined)', missingWhere],
    [
      'yield db.update(users).set(patch).$dynamic().where(predicate).where(undefined)',
      missingWhere,
    ],
    ['yield db.update(users).set(patch).from(subquery).where(predicate).returning()'],
    ['{ const db = new Map(); db.delete(users) }'],
    ['const items = new Set([users])'],
    ['items.delete(users)'],
    ['yield caches.delete("preview")'],
    ['// oxlint-disable-next-line verluma/require-drizzle-write-where -- 清空一次性测试表。'],
    ['yield db.delete(users)'],
    ['}'],
    [
      'export const deleteWithoutFilter = (service: DbServiceShape) => service.use((rows) => rows.delete(users))',
      missingWhere,
    ],
    [
      'export const updateWithoutFilter = (db: SeedDb, patch) => db.transaction((tx) => tx.update(users).set(patch))',
      missingWhere,
    ],
  ]
  expect(await lintDiagnostics('queries.ts', examples)).toEqual(expectedDiagnostics(examples))
})

it('项目 lint 拦截宽泛 HTTP 错误状态码断言、缺失 S3 校验和策略、未传表格行数上限与原始 CORS origin', async () => {
  const broadStatus = 'verluma(no-broad-error-status-assert)'
  const s3Checksum = 'verluma(require-s3-checksum-policy)'
  const sheetLimits = 'verluma(require-spreadsheet-limits)'
  const rawCors = 'verluma(no-raw-cors-origin)'
  const examples = [
    [
      'export function probe(expect, res, S3Client, parseSpreadsheetBuffer, app, fastifyCors, options, normalizeOrigin) {',
    ],
    ['expect(res.statusCode).toBeGreaterThanOrEqual(400)', broadStatus],
    ['expect(res.status).toBeGreaterThan(399)', broadStatus],
    ['expect(res.statusCode >= 400).toBe(true)', broadStatus],
    ['expect(res.statusCode).toBe(401)'],
    ['new S3Client({ region: "auto" })', s3Checksum],
    ['new S3Client({ region: "auto", requestChecksumCalculation: "WHEN_REQUIRED" })'],
    ['parseSpreadsheetBuffer({ buffer: new Uint8Array(), filename: "a.csv" })', sheetLimits],
    ['parseSpreadsheetBuffer({ buffer: new Uint8Array(), filename: "a.csv", maxRows: 2000 })'],
    ['app.register(fastifyCors, { origin: [options.env.ADMIN_ORIGIN] })', rawCors],
    ['app.register(fastifyCors, { origin: [normalizeOrigin(options.env.ADMIN_ORIGIN)] })'],
    ['}'],
  ]
  expect(await lintDiagnostics('guardrails.ts', examples)).toEqual(expectedDiagnostics(examples))
})

it('契约作用域缺失、语法损坏或无法识别认证类别时中止门禁', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'verluma-scopes-'))
  const file = join(dir, 'scopes.ts')
  try {
    expect(() => loadAuthenticatedContractNames(file)).toThrow(/ENOENT/)
    await writeFile(file, "export const SCOPE_DEFINITIONS = { admin: { auth: 'authenticated' }")
    expect(() => loadAuthenticatedContractNames(file)).toThrow(/无法解析契约作用域文件/)
    await writeFile(file, "export const BACKUP = { admin: { auth: 'authenticated' } }")
    expect(() => loadAuthenticatedContractNames(file)).toThrow(/无法静态读取 SCOPE_DEFINITIONS/)
    await writeFile(file, "export const SCOPE_DEFINITIONS = { admin: { auth: 'unknown' } }")
    expect(() => loadAuthenticatedContractNames(file)).toThrow(/无法静态读取 SCOPE_DEFINITIONS/)
    await writeFile(
      file,
      `export const SCOPE_DEFINITIONS = {
        'admin': { label: "含括号 } 的文案", 'auth': 'authenticated' },
        mobile: { metadata: { nested: true }, auth: "authenticated" },
        public: { label: "auth: 'authenticated'", auth: 'public' },
      } as const satisfies Record<string, object>`,
    )
    expect(loadAuthenticatedContractNames(file)).toEqual(
      new Set(['adminContract', 'mobileContract']),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('受保护契约的实现器必须挂认证中间件', async () => {
  const missingAuth = 'verluma(require-auth-middleware-on-router)'
  const examples = [
    [
      'export function probe(implement, adminContract, clientContract, publicContract, requireAuthMiddleware, middleware) {',
    ],
    ['return ['],
    ['implement(adminContract.users),', missingAuth],
    ['implement(clientContract).use(middleware),', missingAuth],
    ['implement(adminContract).use(middleware).use(requireAuthMiddleware),'],
    ['implement(publicContract),'],
    [']'],
    ['}'],
  ]
  expect(await lintDiagnostics('apps/api/src/features/probe/router.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('Effect lint 拦截吞 Defect、生成器 try、Cause 序列化与嵌套运行时', async () => {
  const promiseIgnore = 'verluma(no-promise-ignore)'
  const tryInGen = 'verluma(no-try-in-effect-gen)'
  const stringCause = 'verluma(no-string-cause)'
  const nestedRun = 'verluma(no-nested-run-promise)'
  const examples = [
    ["import { Cause, Effect } from 'effect'"],
    ['export function probe(run, effect, exit, error, runtime) {'],
    ['return ['],
    ['Effect.promise(run).pipe(Effect.ignore),', promiseIgnore],
    ['Effect.ignore(Effect.promise(run)),', promiseIgnore],
    ['Effect.tryPromise(run).pipe(Effect.ignore),'],
    ['Effect.promise(run).pipe(Effect.ignoreCause),'],
    ['Effect.gen(function* () { try { yield* effect } finally { run() } }),', tryInGen],
    ['Effect.fnUntraced(function* () { try { yield* effect } finally { run() } }),', tryInGen],
    ["Effect.fn('probe')(function* () { try { yield* effect } finally { run() } }),", tryInGen],
    ['Effect.gen(function* () { return yield* Effect.ensuring(effect, Effect.sync(run)) }),'],
    ['String(exit.cause),', stringCause],
    ['String(error.cause),'],
    ['Effect.catchCause((cause) => Effect.succeed(String(cause))),', stringCause],
    ['Effect.catchCause((cause) => Effect.succeed(Cause.pretty(cause))),'],
    ['Effect.gen(function* () { return yield* Effect.runPromise(effect) }),', nestedRun],
    ['Effect.tryPromise({ try: () => runtime.runPromiseExit(effect), catch: String }),', nestedRun],
    ['Effect.gen(function* () { return yield* runtime.contextEffect(effect) }),'],
    ['Effect.runPromise(effect),'],
    [']'],
    ['}'],
  ]
  expect(await lintDiagnostics('effect-probe.ts', examples)).toEqual(expectedDiagnostics(examples))
})
