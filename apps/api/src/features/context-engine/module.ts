import { hash } from 'node:crypto'
import { isAbsolute } from 'node:path'

import { Context, Effect, Layer } from 'effect'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { openParsers } from '#infra/context-engine/components'
import { doclingParser } from '#infra/context-engine/docling'
import { loadJieba } from '#infra/context-engine/jieba'
import { openLedger, readDeepSeekBalance } from '#infra/context-engine/ledger'
import { hostedModels, type ModelProvider } from '#infra/context-engine/models'
import { localRetrieval } from '#infra/context-engine/retrieval'
import { DbService } from '#infra/db.layer'
import type { AppEnv } from '#infra/env'
import { HatchetService } from '#infra/hatchet.layer'
import { makeOutboxWakeup } from '#infra/outbox'
import { StepContextProvider } from '#shared/context-provider'
import { CreationReview } from '#shared/creation-binding'
import type { ModuleManifest } from '#shared/module-manifest'
import type { ContextAssessment, ContextAssessmentInput } from '@verluma/contract'

import { tableComponents } from '../../composition/table-components.gen.ts'
import { locates, planRetrieval, reviewRelation } from './logic.ts'
import { ContextBackend, ContextDatabase, ContextModels, withReviewedTransaction } from './ports.ts'
import { checkDatabaseRoles } from './repo.ts'
import { assess, stepProof, validateStep } from './service.ts'
import { contextBuildTask } from './tasks.ts'

const role = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/)
  .refine((name) => name !== 'none')
const roleMap = z
  .strictObject({
    app: role,
    source: role,
    reader: role.optional(),
    intake: role.optional(),
    revoker: role.optional(),
    worker: role.optional(),
    publisher: role.optional(),
  })
  .refine((map) => new Set(Object.values(map)).size === Object.keys(map).length)

export function contextDatabaseLayer(
  env: Pick<
    AppEnv,
    | 'APP_ROLE'
    | 'CONTEXT_PARSER'
    | Extract<keyof AppEnv, `CONTEXT_DOCLING_${string}`>
    | 'CONTEXT_RETRIEVAL'
    | 'CONTEXT_SEGMENTER_WASM'
    | 'CONTEXT_DATABASE_URL'
    | 'CONTEXT_DATABASE_ROLES'
  >,
) {
  return Layer.effect(
    ContextDatabase,
    Effect.gen(function* () {
      const { CONTEXT_DATABASE_URL: url, CONTEXT_DATABASE_ROLES: mapping } = env
      if (url === undefined && mapping === undefined) {
        return undefined
      }
      if (!url || !mapping) {
        return yield* Effect.fail(new Error('上下文数据库连接与运行角色须同时配置'))
      }
      const roles = yield* Effect.try({
        try: () => roleMap.parse(JSON.parse(mapping)),
        catch: () => new Error('上下文数据库角色映射无效，请核对独立角色名'),
      })
      if (
        (env.APP_ROLE !== 'worker' && !(roles.reader && roles.intake && roles.revoker)) ||
        (env.APP_ROLE !== 'api' && !(roles.worker && roles.publisher))
      ) {
        return yield* Effect.fail(new Error('上下文数据库缺少当前进程所需的运行角色'))
      }
      const app = yield* DbService
      const pool = yield* Layer.build(
        DbService.layerPostgres(url, { max: 4, healthName: 'context-postgres' }),
      )
      const db = Context.get(pool, DbService)
      const ok = yield* checkDatabaseRoles(app, db, roles)
      if (!ok) {
        return yield* Effect.fail(
          new Error('上下文数据库身份校验失败，请核对同库、独立登录账号及角色授权'),
        )
      }
      const hatchet = yield* HatchetService
      const wakeup = yield* makeOutboxWakeup(app, hatchet, contextBuildTask)
      const path = env.CONTEXT_SEGMENTER_WASM
      const segment =
        path && env.APP_ROLE !== 'worker'
          ? yield* Effect.tryPromise({
              try: () => loadJieba(path),
              catch: () => new Error('上下文分词组件加载或自检失败'),
            })
          : undefined
      const raw = env.CONTEXT_RETRIEVAL
      const retrieval = raw
        ? yield* Effect.try({
            try: () => localRetrieval(raw),
            catch: () => new Error('上下文检索配置无效，请检查组件路径和时限'),
          })
        : undefined
      if (retrieval) {
        yield* Effect.addFinalizer(() => Effect.sync(retrieval.close))
      }
      if (env.CONTEXT_PARSER) {
        yield* Effect.logWarning(
          'CONTEXT_PARSER 已停用。请按格式选装表格组件或配置独立 Docling 服务',
        )
      }
      const components =
        env.APP_ROLE === 'worker'
          ? undefined
          : yield* Effect.acquireRelease(
              Effect.promise(() =>
                openParsers(
                  tableComponents,
                  env.CONTEXT_DOCLING_URL
                    ? doclingParser({
                        url: env.CONTEXT_DOCLING_URL,
                        key: env.CONTEXT_DOCLING_KEY,
                        version: env.CONTEXT_DOCLING_VERSION ?? '',
                        formats: env.CONTEXT_DOCLING_FORMATS?.split(',').map((f) => f.trim()) ?? [],
                        timeoutMs: Number(env.CONTEXT_DOCLING_TIMEOUT_MS ?? 15_000),
                        concurrency: Number(env.CONTEXT_DOCLING_CONCURRENCY ?? 1),
                      })
                    : undefined,
                ),
              ),
              (resource) => Effect.promise(resource.close),
            )
      const parser = components?.parser
      if (parser && tableComponents.csv && !parser.formats.includes('csv')) {
        yield* Effect.logWarning('CSV 解析不可用，请检查 Rust 资产和协议')
      }
      if (parser && tableComponents.xlsx && !parser.formats.includes('xlsx')) {
        yield* Effect.logWarning('XLSX 解析不可用，请检查 Excelize 资产和协议')
      }
      return { db, roles, wakeup, segment, retrieval, parser }
    }),
  )
}

// 无显式外发配置就不加载提供方。每台机器必须共享一个账本，多机部署需替换 CallBudget。
const extractor = z.strictObject({
  ledger: z.string().refine(isAbsolute),
  ceilingCny: z.string().regex(/^\d{1,7}(?:\.\d{1,8})?$/u),
  timeoutMs: z.int().positive().max(60_000),
})

function contextModelLayer(
  env: Pick<
    AppEnv,
    | 'CONTEXT_EXTRACTOR'
    | 'CONTEXT_EXTRACTOR_KEY'
    | 'CONTEXT_SILICONFLOW'
    | 'CONTEXT_SILICONFLOW_KEY'
    | 'APP_ROLE'
  >,
) {
  return Layer.effect(
    ContextModels,
    Effect.gen(function* () {
      const cloud = env.CONTEXT_SILICONFLOW
      const siliconflow = env.CONTEXT_SILICONFLOW_KEY
      let retrieval: ModelProvider = {}
      if (cloud) {
        if (!siliconflow) {
          return yield* Effect.fail(new Error('缺少硅基流动检索密钥'))
        }
        const settings = yield* Effect.try({
          try: () => extractor.parse(JSON.parse(cloud)),
          catch: () => new Error('硅基流动检索配置无效'),
        })
        const budget = yield* Effect.try({
          try: () => openLedger(settings.ledger, { siliconflow: settings.ceilingCny }),
          catch: () => new Error('无法打开检索费用账本'),
        })
        yield* Effect.addFinalizer(() => Effect.sync(() => budget.close()))
        retrieval = hostedModels({ keys: { siliconflow }, budget, timeoutMs: settings.timeoutMs })
      }
      const config = env.CONTEXT_EXTRACTOR
      const key = env.CONTEXT_EXTRACTOR_KEY
      if (!config || env.APP_ROLE === 'worker') {
        return cloud ? retrieval : undefined
      }
      if (!key) {
        return yield* Effect.fail(new Error('外部原文核验缺少独立的提供方密钥'))
      }
      const options = yield* Effect.try({
        try: () => extractor.parse(JSON.parse(config)),
        catch: () => new Error('外部原文核验配置无效'),
      })
      const ledger = yield* Effect.try({
        try: () => openLedger(options.ledger, { deepseek: options.ceilingCny }),
        catch: () => new Error('无法打开原文核验费用账本'),
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => ledger.close()))
      const available = yield* Effect.tryPromise({
        try: async (signal) => {
          const balance = await readDeepSeekBalance(
            key,
            AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
          )
          ledger.confirmDeepSeek(balance)
        },
        catch: () => new Error('无法核实模型余额'),
      }).pipe(Effect.result)
      if (available._tag === 'Failure') {
        yield* Effect.logWarning('原文核验余额不可用，保留本地摘录')
        return cloud ? retrieval : undefined
      }
      return {
        ...retrieval,
        ...hostedModels({ keys: { deepseek: key }, budget: ledger, timeoutMs: options.timeoutMs }),
      }
    }),
  )
}

type StepCheck = NonNullable<typeof StepContextProvider.Service>['check']

// assess 已按本次主体和可见范围回读原件。裁决中的 evidenceIds 还包含仅相关的候选，
// 每个交给人核对的引用都要另做定位，不能让一篇合格资料为同批次的其他条目背书。
function stepReview(
  { query, readings, previousGeneration }: Parameters<StepCheck>[0],
  input: ContextAssessmentInput,
  result: ContextAssessment,
  local: boolean,
): Effect.Success<ReturnType<StepCheck>> {
  const needs = result.decisions.map((decision) => new Set(decision.evidenceIds))
  const plans = readings ? [] : planRetrieval(query).needs
  const selected = new Map<string, string>()
  let refutes = false
  let conflict = false
  for (const { id, item, background } of result.evidence) {
    if (item.source !== 'document' || item.precision !== 'exact' || item.reviewRequired) {
      continue
    }
    const passage = { title: item.title, content: item.text }
    // 先看反例，再按需求筛选正例。另一份规范可能只在按名称补查时出现。
    if (readings) {
      const relation = reviewRelation(readings, passage)
      conflict ||= relation === 'conflict'
      refutes ||= relation === 'refutes'
      if (relation !== 'supports' || !needs.every((ids) => ids.has(id))) {
        continue
      }
    } else if (!needs.some((ids) => ids.has(id)) || !plans.some((plan) => locates(plan, passage))) {
      continue
    }
    if (!background) {
      selected.set(id, item.ref)
    }
  }
  const refs = [...selected.values()]
  const review = hash('sha256', JSON.stringify([query, readings, result.rules, refs.toSorted()]))
  const { generation, proof } = stepProof(input, result, review)
  if (result.status === 'stale') {
    return { state: 'stale', generation }
  }
  if (conflict || result.status === 'conflict' || (refutes && refs.length)) {
    return { state: 'conflict', generation }
  }
  if (refutes || result.decisions.some((decision) => decision.state === 'refuted')) {
    return { state: 'refuted', generation }
  }
  if (result.status !== 'evidence') {
    return { state: result.status, generation }
  }
  if (
    result.blocked ||
    !needs.length ||
    !refs.length ||
    refs.length > 8 ||
    result.decisions.some(
      (decision) =>
        decision.state !== 'supported' || !decision.evidenceIds.some((id) => selected.has(id)),
    )
  ) {
    return { state: 'partial', generation }
  }
  if (previousGeneration && previousGeneration !== generation) {
    return { state: 'stale', generation }
  }
  return { state: 'evidence', generation, ref: refs[0], refs, ...(local && { proof }) }
}

export function stepContextLayer() {
  return Layer.effectContext(
    Effect.gen(function* () {
      const db = yield* DbService
      const authz = yield* AuthzService
      const check: StepCheck = Effect.fnUntraced(function* (request) {
        if (!Number.isFinite(request.budgetMs) || request.budgetMs < 1) {
          return { state: 'unavailable' as const }
        }
        const deadlineMs = Math.max(1, Math.min(60_000, Math.floor(request.budgetMs)))
        const extra = request.readings?.[1]
        // 只做本地查询。时间紧时先保证主查，追加主题未完成由核验结果报告缺口。
        const rounds = Math.min(
          extra ? 3 : 2,
          Math.ceil(deadlineMs / 1000),
          request.limits?.rounds ?? 3,
        )
        const input: ContextAssessmentInput = {
          version: 2,
          task: 'lookup',
          query: (request.readings?.[0] ?? request.query).trim(),
          // 在同一份检索预算内按名称补查，避免漏掉只列出不同编号的规范。
          aspects: extra ? [extra.trim()] : undefined,
          budget: {
            deadlineMs,
            rounds,
            candidates: Math.min(64 * rounds, request.limits?.candidates ?? 192),
            maxBytes: Math.min(16384 * rounds, request.limits?.maxBytes ?? 49152),
          },
        }
        const result = yield* assess(input).pipe(
          Effect.provideService(DbService, db),
          Effect.provideService(AuthzService, authz),
        )
        request.account?.(result.meter)
        return stepReview(request, input, result, !(yield* ContextBackend))
      })
      return Context.make(StepContextProvider, { check }).pipe(
        Context.add(CreationReview, {
          withTransaction: withReviewedTransaction,
          validate: (input) => validateStep(input).pipe(Effect.provideService(AuthzService, authz)),
        }),
      )
    }),
  )
}

export const moduleManifest = {
  id: 'context-engine',
  registry: { bindings: ['admin:context-engine'] },
  files: [
    '.agents/skills/context-engine/SKILL.md',
    'apps/api/src/features/context-engine/**',
    'apps/api/src/infra/context-engine/**',
    'apps/api/src/shared/context-engine/**',
    'apps/api/src/testing/context-engine/**',
    'libs/contract/src/domains/context-engine/**',
    'libs/contract/src/context-engine/**',
    'libs/db/src/schema/context-engine*.ts',
    'libs/db/src/context-engine/**',
    'apps/admin/src/features/context-engine/**',
    'apps/admin/src/routes/_authenticated/context-engine.tsx',
    'apps/admin/src/routes/_authenticated/context-engine_.*.tsx',
  ],
  contributes: { layers: [contextDatabaseLayer, contextModelLayer, stepContextLayer] },
} satisfies ModuleManifest
