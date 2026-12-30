import { spawnSync } from 'node:child_process'
import { glob, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
      rule ? [rule].flat().map((code) => [index + 1, code, severity]) : [],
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

it('项目 lint 拦截宽泛 HTTP 错误状态码断言、缺失 S3 校验和策略与原始 CORS origin', async () => {
  const broadStatus = 'verluma(no-broad-error-status-assert)'
  const s3Checksum = 'verluma(require-s3-checksum-policy)'
  const rawCors = 'verluma(no-raw-cors-origin)'
  const examples = [
    ['export function probe(expect, res, S3Client, app, fastifyCors, options, normalizeOrigin) {'],
    ['expect(res.statusCode).toBeGreaterThanOrEqual(400)', broadStatus],
    ['expect(res.status).toBeGreaterThan(399)', broadStatus],
    ['expect(res.statusCode >= 400).toBe(true)', broadStatus],
    ['expect(res.statusCode).toBe(401)'],
    ['new S3Client({ region: "auto" })', s3Checksum],
    ['new S3Client({ region: "auto", requestChecksumCalculation: "WHEN_REQUIRED" })'],
    ['app.register(fastifyCors, { origin: [options.env.ADMIN_ORIGIN] })', rawCors],
    ['app.register(fastifyCors, { origin: [normalizeOrigin(options.env.ADMIN_ORIGIN)] })'],
    ['}'],
  ]
  expect(await lintDiagnostics('guardrails.ts', examples)).toEqual(expectedDiagnostics(examples))
})

it.each(['apps/api/src/feature/worker.ts', 'apps/admin/src/api/worker.ts'])(
  '%s 禁止导入表格包和跨包相对路径、子路径与间接导出',
  async (filename) => {
    const boundary = 'verluma(spreadsheet-boundaries)'
    const examples = [
      ['export { readRows } from "@verluma/excelize"', boundary],
      ['export * from "@verluma/csv"', boundary],
      ['export type { ExcelizeLimits } from "@verluma/excelize/src/index.ts"', boundary],
      ['export const worker = () => import(`@verluma/csv/src/index.ts`)', boundary],
      ['export const csv = require("@verluma/csv")', boundary],
      ['export import engine = require("@verluma/excelize")', boundary],
      ['import "../../../../node_modules/@verluma/csv/src/index.ts"', boundary],
      [
        'export type Csv = import("@verluma/csv").CsvPool',
        ['typescript(consistent-type-imports)', boundary],
      ],
      ['import "../../../../libs/excelize/src/index.ts"', boundary],
      ['export const dynamic = () => import("../../../../libs/csv/src/index.ts")', boundary],
    ]
    expect(await lintDiagnostics(filename, examples)).toEqual(expectedDiagnostics(examples))
  },
)

it('表格包内部仅允许依赖自身与 Node 内置模块', async () => {
  const boundary = 'verluma(spreadsheet-boundaries)'
  const examples = [
    ['import "node:stream"'],
    ['import "./protocol.ts"'],
    ['import "@verluma/csv"', boundary],
    ['import "../../contract/src/index.ts"', boundary],
    ['import "effect"', boundary],
  ]
  expect(await lintDiagnostics('libs/excelize/src/engine.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it.each([
  ['libs/excelize/scripts/check.mjs', 'csv'],
  ['libs/csv/scripts/build.mjs', 'excelize'],
  ['libs/csv/experiment/stream.mjs', 'excelize'],
])('%s 允许构建工具和同包入口，拒绝跨包引用', async (filename, other) => {
  const boundary = 'verluma(spreadsheet-boundaries)'
  const examples = [
    ['import "node:stream"'],
    ['import "vite-plus/pack"'],
    ['import "../src/index.ts"'],
    ['import "../../contract/src/index.ts"', boundary],
    [`import "@verluma/${other}"`, boundary],
    [`import "../../${other}/src/index.ts"`, boundary],
  ]
  expect(await lintDiagnostics(filename, examples)).toEqual(expectedDiagnostics(examples))
})

it('XLSX 三入口和导入别名均检查显式预算，禁止只传业务行数', async () => {
  const limitsRule = 'verluma(require-spreadsheet-limits)'
  const boundary = 'verluma(spreadsheet-boundaries)'
  const examples = [
    ['import { readRows as scan, writeRows, inspectWorkbook } from "@verluma/excelize"'],
    ['import "@verluma/csv"', boundary],
    ['import "@verluma/excelize/internal"', boundary],
    ['import "../../../../libs/excelize/src/index.ts"', boundary],
    ['export function probe(source,limits,signal,config) {'],
    ['scan(source)', limitsRule],
    ['const read = scan'],
    ['read(source)', limitsRule],
    ['scan(source, { ...config })', limitsRule],
    ['const incomplete = {limits: {maxRows: 500}}'],
    ['inspectWorkbook(source, incomplete)', limitsRule],
    ['writeRows({limits: undefined})', limitsRule],
    ['writeRows({limits: {} as never})', limitsRule],
    ['scan(source, {limits,signal})'],
    ['const options = {limits,signal}'],
    ['inspectWorkbook(source, options)'],
    ['writeRows({...config,limits})'],
    ['}'],
  ]
  expect(await lintDiagnostics('apps/api/src/infra/spreadsheet.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('CSV 读写必须携带安全预算，允许无业务行数限制', async () => {
  const limitsRule = 'verluma(require-spreadsheet-limits)'
  const boundary = 'verluma(spreadsheet-boundaries)'
  const examples = [
    ['import { createCsvPool } from "@verluma/csv"'],
    ['import "@verluma/excelize"', boundary],
    ['import "@verluma/csv/unsafe"', boundary],
    ['export function probe(headers,source,signal,timeoutMs,limits,policy,csvOptions) {'],
    ['const pool = createCsvPool()'],
    ['pool.readCsv(source)', limitsRule],
    ['const { readCsv: parse } = pool'],
    ['parse(source, { timeoutMs })', limitsRule],
    ['pool.readCsv(source,{limits})', limitsRule],
    ['pool["writeCsv"](headers,source,{timeoutMs,limits:null})', limitsRule],
    ['pool.writeCsv(headers,source,{timeoutMs,limits:{maxRows:100}})', limitsRule],
    [
      'pool.readCsv(source,{signal,timeoutMs,limits:{maxBytes:1024,maxCells:10,maxColumns:5,maxRecordBytes:128,maxFieldBytes:20}})',
    ],
    ['const options = csvOptions(policy,signal,policy.maxBytes)'],
    ['pool.writeCsv(headers,source,options)'],
    ['pool.readCsv(source,{limits,timeoutMs,signal})'],
    ['}'],
  ]
  expect(await lintDiagnostics('apps/api/src/infra/csv.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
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
      "export const SCOPE_DEFINITIONS = makeScopes({ admin: { auth: 'authenticated' } })!",
    )
    expect(() => loadAuthenticatedContractNames(file)).toThrow(/无法静态读取 SCOPE_DEFINITIONS/)
    await writeFile(
      file,
      `export const SCOPE_DEFINITIONS = ({
        'admin': { label: "含括号 } 的文案", 'auth': 'authenticated' },
        mobile: { metadata: { nested: true }, auth: "authenticated" },
        public: { label: "auth: 'authenticated'", auth: 'public' },
      } as const satisfies Record<string, object>)!`,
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

it('业务代码拒绝虚构记录、无理由忽略失败和事务内直接外发', async () => {
  const fake = 'verluma(no-fabricated-record)'
  const io = 'verluma(no-transaction-io)'
  const reason = 'verluma(require-ignore-reason)'
  const examples = [
    ['export const example = "2025-01-01T00:00:00.000Z"', 'verluma(no-hardcoded-timestamp)'],
    [
      "export function guard(row) { if (row.kind === 'a') { return 1 } if (row.kind === 'b') { return 2 } return 0 }",
    ],
    ['export function probe(row, db, work, redis) {'],
    ['return ['],
    ["row?.id ?? '',", fake],
    ['row?.createdAt ?? currentInstant,', fake],
    ['row?.id ?? null,'],
    ["row?.description ?? '',"],
    ['db.withTransaction(Effect.promise(() => fetch(url))),', io],
    ['db.withTransaction(redis.del(key)),', io],
    ['db.withTransaction(db.onAfterCommit(redis.del(key))),'],
    ['db.withTransaction(db.onAfterCommit(Effect.promise(() => fetch(url)))),'],
    ['db.withTransaction(db.onAfterCommit(fetch(url))),', io],
    ['work.pipe(Effect.ignore),', reason],
    ['// 忽略原因：提交后的通知失败不能回滚数据。'],
    ['work.pipe(Effect.ignore),'],
    ['] }'],
  ]
  expect(await lintDiagnostics('apps/api/src/features/probe/service.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('任务状态写入同时检查旧状态、返回行及结果消费', async () => {
  const rule = 'verluma(require-job-transition)'
  const update = "db.update(syncJobs).set({status:'done'})"
  const guard = "eq(syncJobs.status,'running')"
  const examples = [
    ['export const append = (conditions, value) => conditions.push(value)'],
    ['export async function probe(db) {'],
    [`await ${update}.where(${guard}).returning()`, rule],
    [`const a = await ${update}.where(eq(syncJobs.id,id)).returning()`, rule],
    [`const b = await ${update}.where(${guard})`, rule],
    [`const c = await ${update}.where(and(eq(syncJobs.id,id),${guard})).returning()`],
    [`const d = await ${update}.where(or(eq(syncJobs.id,id),${guard})).returning()`, rule],
    ['return [a,b,c,d] }'],
  ]
  expect(await lintDiagnostics('apps/api/src/features/probe/repo.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('纯逻辑禁止经相对路径、动态导入或全局函数直接执行副作用', async () => {
  const rule = 'verluma(no-io-in-logic)'
  const examples = [
    ["import type { DrizzleDb } from '#infra/db.layer'"],
    ['export type Db = DrizzleDb'],
    ["import { client } from '../../infra/redis.layer.ts'", rule],
    ["export const load = () => import('./repo.ts')", rule],
    ['export const run = () => fetch(client.url)', rule],
    ['export const pick = () => Math.random()', rule],
    ['export const select = (values, index) => values[index]'],
  ]
  expect(await lintDiagnostics('apps/api/src/features/probe/logic.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('仅拦截弹窗和抽屉内的默认聚焦，允许普通页面聚焦和展示固定时间', async () => {
  const rule = 'verluma(no-default-focus)'
  const examples = [
    ['export const form = <input autoFocus />'],
    ['export const text = "2025-01-01T00:00:00.000Z"'],
    ['export const dialog = <DialogContent><div><input autoFocus /></div></DialogContent>', rule],
    ['export const sheet = <SheetPrimitive.Popup initialFocus={true} />', rule],
    [
      'export const alert = <AlertDialogContent initialFocus={false}><input autoFocus={false} /></AlertDialogContent>',
    ],
    ['export const tip = <Popover initialFocus={true} />'],
  ]
  expect(await lintDiagnostics('apps/admin/src/features/probe/view.tsx', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it('业务切片仅组合 Effect，拦截别名、解构和回调引用，单处只报一次', async () => {
  const rule = 'verluma(no-nested-run-promise)'
  const examples = [
    ["import { Effect as E, ManagedRuntime as M } from 'effect'"],
    ["import * as Fx from 'effect'"],
    ["import * as API from 'effect/Effect'"],
    ["import { runCallbackWith as run } from 'effect/Effect'", rule],
    ["import { make as build } from 'effect/ManagedRuntime'", rule],
    ["import type { runSync as Run } from 'effect/Effect'"],
    ["import { Effect } from 'other'"],
    ['export const fork = E.runFork', rule],
    ['export const start = Fx.Effect.runForkWith(ctx)', rule],
    ['export const values = jobs.map(API.runSyncExit)', rule],
    ["export const callback = (E as typeof E)['runCallback']", rule],
    ['export const { runSyncWith: execute } = E', rule],
    ['const Alias = E'],
    ['export const sync = Alias.runSyncExitWith', rule],
    ['export const make = M.make', rule],
    ['export const { Effect: { runFork: startJob } } = Fx', rule],
    ['export const { ManagedRuntime: { make: createRuntime } } = Fx', rule],
    ['export function assign(invoke) { ({runCallback: invoke} = E); return invoke }', rule],
    ["export { runSync as executeSync } from 'effect/Effect'", rule],
    ["export type { runSync as RunnerType } from 'effect/Effect'"],
    ["export { runSync as otherRun } from 'other'"],
    ['export const { Effect: { runSync: external } } = client'],
    ['export const { Effect: Local } = Fx'],
    ['export const deferred = Local.runPromiseExit', rule],
    ['const AppRuntime = M'],
    ['export const factory = AppRuntime.make', rule],
    [
      'export const direct = (runtime) => Effect.gen(function* () { return yield* runtime.runPromise(effect) })',
      rule,
    ],
    ['export const nested = E.gen(function* () { return yield* E.runPromise(effect) })', rule],
    ['export const asyncRun = E.runPromiseExitWith', rule],
    ['export const test = (runtime) => runtime.runSync(effect)', rule],
    ['export const legal = (E: Client) => [E.runSync(), Effect.runFork(), E.make()]'],
    ['export const more = [M.isManagedRuntime, API.forkChild, run, build]'],
    ['export type Runner = Run'],
  ]
  expect(await lintDiagnostics('apps/api/src/features/demo/service.ts', examples)).toEqual(
    expectedDiagnostics(examples),
  )
})

it.each([
  'runtime.ts',
  'http/plugins/sse.plugin.ts',
  'shared/sse-hub.ts',
  'infra/redis.layer.ts',
  'features/demo/service.test.ts',
])('允许执行适配器和测试 %s', async (file) => {
  expect(
    await lintDiagnostics('apps/api/src/' + file, [
      ["import { Effect, ManagedRuntime } from 'effect'"],
      ['export const build = ManagedRuntime.make'],
      ['export const run = Effect.runForkWith(ctx)'],
      ['export const read = Effect.runSync(effect)'],
    ]),
  ).toEqual({ status: 0, diagnostics: [] })
})

it('所有工作区库都声明依赖边界，打印编译器仅供 API 使用', async () => {
  const root = dirname(import.meta.dirname)
  const {
    settings: { boundaries },
  } = JSON.parse(await readFile(join(root, '.oxlintrc.json'), 'utf8'))
  const patterns = boundaries.elements.map(({ pattern }) => pattern)
  for await (const file of glob('libs/*/package.json', { cwd: root })) {
    expect(patterns).toContain(dirname(file).replaceAll('\\', '/') + '/**')
  }
  const consumers = boundaries.rules.filter(({ allow }) => allow.includes('typst'))
  expect(consumers.map(({ from }) => from).sort()).toEqual(['api', 'typst'])
})
