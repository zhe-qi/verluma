import process from 'node:process'

import { ConcurrencyLimitStrategy } from '@hatchet-dev/typescript-sdk/v1'
import { Clock, Effect, Exit, Fiber } from 'effect'
import { z } from 'zod'

import { AppError, CapacityUnavailable, appError, isAppErrorLike } from '#shared/errors'
import type { RunAttempt } from '#shared/job-attempt'

import { configuredValue } from './runtime-config.ts'

const positive = z.int().positive()
const scope = z.enum(['imports', 'users', 'dicts', 'audit_logs', 'params', 'login_logs'])
type Scope = z.infer<typeof scope>
const baseBudget = z.strictObject({
  maxInputBytes: positive.max(2_147_483_647),
  maxOutputBytes: positive.max(2_147_483_647),
  maxUnzipBytes: positive,
  maxTempBytes: positive,
  maxCells: positive.max(0xffffffff),
  maxColumns: positive.max(512),
  maxSheets: positive.max(64),
  maxRecordBytes: positive.max(4 * 1024 * 1024),
  maxFieldBytes: positive,
  timeoutMs: positive.min(1000).max(86400000),
  memoryBytes: positive,
  cpu: positive,
  maxProcesses: positive,
  slotCost: positive,
  maxRuns: positive,
  quotas: z.partialRecord(scope, positive.max(0xffffffff)).optional(),
})
const budget = baseBudget.refine(
  (v) => v.maxTempBytes >= v.maxInputBytes && v.maxFieldBytes <= v.maxRecordBytes,
)
const policy = baseBudget
  .omit({ quotas: true })
  .extend({ version: z.literal(1), kind: scope, maxRows: positive.optional() })
export type TransferPolicy = z.infer<typeof policy>

const testBudget = {
  maxInputBytes: 67108864,
  maxOutputBytes: 67108864,
  maxUnzipBytes: 268435456,
  maxTempBytes: 536870912,
  maxCells: 8000000,
  maxColumns: 64,
  maxSheets: 64,
  maxRecordBytes: 1048576,
  maxFieldBytes: 262144,
  timeoutMs: 300000,
  memoryBytes: 268435456,
  cpu: 2,
  maxProcesses: 4,
  slotCost: 4,
  maxRuns: 4,
}
export function deploymentBudget() {
  if (
    process.env.NODE_ENV === 'development' &&
    ['1', 'true'].includes(process.env.VERLUMA_DEV_LITE ?? '')
  ) {
    return undefined
  }
  const raw = configuredValue(process.env, 'VERLUMA_TRANSFER_BUDGET')
  if (!raw) {
    return process.env['NODE_ENV'] === 'test' ? budget.parse(testBudget) : undefined
  }
  const slots = Number(process.env['HATCHET_WORKER_SLOTS'] ?? 16)
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('VERLUMA_TRANSFER_BUDGET 需要有效的 JSON')
  }
  const parsed = budget.safeParse(value)
  if (
    !parsed.success ||
    !Number.isSafeInteger(slots) ||
    parsed.data.slotCost > slots ||
    parsed.data.maxProcesses < Math.floor(slots / parsed.data.slotCost)
  ) {
    throw new Error('VERLUMA_TRANSFER_BUDGET 表格处理预算无效')
  }
  return parsed.data
}

export const requireTransferAdmission = Effect.suspend(() =>
  deploymentBudget()
    ? Effect.void
    : Effect.fail(new CapacityUnavailable({ message: '未设置文件服务安全预算' })),
)
export const transferPolicy = (kind: Scope) =>
  Effect.suspend(() => {
    const config = deploymentBudget()
    if (!config) {
      return appError('INTERNAL_SERVER_ERROR', undefined, {
        message: '文件任务未启用，请配置 transfers.budget',
        why: '缺少文件任务安全预算',
        retryable: false,
      })
    }
    const { quotas, ...limits } = config
    const maxRows = quotas?.[kind]
    return Effect.succeed<TransferPolicy>({
      ...limits,
      version: 1,
      kind,
      ...(maxRows ? { maxRows } : {}),
    })
  })

export const verifyTransferPolicy = Effect.fnUntraced(function* (kind: Scope, value: unknown) {
  const frozen = policy.safeParse(value)
  const current = yield* transferPolicy(kind)
  if (
    !frozen.success ||
    frozen.data.kind !== kind ||
    Object.entries(current).some(([key, limit]) => {
      if (
        ['maxProcesses', 'slotCost', 'maxRuns', 'cpu', 'memoryBytes', 'timeoutMs'].includes(key)
      ) {
        return false
      }
      const prior = frozen.data[key as keyof TransferPolicy]
      return typeof limit === 'number' && (typeof prior !== 'number' || prior > limit)
    })
  ) {
    return yield* appError('STATE_TRANSITION_CONFLICT', {
      resource: '文件任务策略',
      from: '需重新验证',
      to: '执行',
    })
  }
  const { maxProcesses, slotCost, maxRuns, cpu, memoryBytes, timeoutMs } = current
  return {
    ...frozen.data,
    maxProcesses,
    slotCost,
    maxRuns,
    cpu,
    memoryBytes,
    timeoutMs: Math.min(timeoutMs, frozen.data.timeoutMs),
  }
})

export function fileTaskOptions(kind: 'imports' | 'exports') {
  const config = deploymentBudget()
  const timeout = `${Math.ceil((config?.timeoutMs ?? 60000) / 1000)}s` as const
  return {
    slotCost: config?.slotCost ?? 1,
    executionTimeout: timeout,
    scheduleTimeout: timeout,
    concurrency: {
      expression: `'file-${kind}'`,
      maxRuns: config?.maxRuns ?? 1,
      limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
    },
  }
}

export function isTransientTransferError(error: unknown) {
  return (
    isAppErrorLike(error) && error.code === 'INTERNAL_SERVER_ERROR' && error.retryable !== false
  )
}

// 不能把已持有事务上下文的业务搬进竞速 Fiber。定时器只发中断，业务在原 Fiber 收尾，
// 由领取时的中断掩码接住 Exit，随后才能释放本次领取或标记失败。
class StageTimeout extends AppError {}
const stageTimeout = () =>
  new StageTimeout({
    code: 'INTERNAL_SERVER_ERROR',
    status: 500,
    retryable: false,
    message: '文件处理阶段已超时',
  })
export function transferTimedOut(error: unknown) {
  return error instanceof StageTimeout
}

export const runTransferStage = Effect.fnUntraced(function* <A, E, R>(
  run: RunAttempt,
  deadline: Temporal.Instant | null,
  work: Effect.Effect<A, E, R>,
) {
  const remaining = (deadline?.epochMilliseconds ?? 0) - (yield* Clock.currentTimeMillis)
  const timeout = deploymentBudget()?.timeoutMs ?? 1000
  const duration = Math.min(remaining, timeout) - Math.min(1000, Math.ceil(timeout / 10))
  if (duration <= 0) {
    return Exit.fail(stageTimeout())
  }
  const owner = yield* Effect.fiber
  const timerState = { timedOut: false }
  const timer = Effect.sleep(duration).pipe(
    Effect.andThen(
      Effect.sync(() => {
        timerState.timedOut = true
        owner.interruptUnsafe()
      }),
    ),
    Effect.interruptible,
  )
  const result = yield* Effect.acquireUseRelease(
    Effect.forkChild(timer, { startImmediately: true }),
    () => run(work),
    Fiber.interrupt,
  )
  return timerState.timedOut && Exit.isFailure(result) ? Exit.fail(stageTimeout()) : result
})
