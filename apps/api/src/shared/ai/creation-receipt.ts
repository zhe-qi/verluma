import { hash } from 'node:crypto'

import { and, eq, inArray } from 'drizzle-orm'
import { Effect } from 'effect'

import { DbService } from '#infra/db.layer'
import { IdempotencyService } from '#infra/idempotency.layer'
import type { Permission } from '@verluma/authz/actions'
import { idempotencyKeys } from '@verluma/db/schema'

import { StepContextProvider } from '../context-provider.ts'
import {
  binding,
  CreationReview,
  confirmation,
  confirmedPayload,
  expired,
  readEntry,
  receipt,
  type Kind,
  type ReviewProof,
} from '../creation-binding.ts'
import { currentInstant } from '../current-instant.ts'
import type { CurrentActor } from '../request-context.ts'
import {
  checkedReview,
  type CheckedReview,
  type ReviewRequirement,
  type ReviewStamp,
} from './task-requirements.ts'

type CheckResult = Effect.Success<
  ReturnType<NonNullable<typeof StepContextProvider.Service>['check']>
>
type Outcome =
  | { state: Exclude<CheckResult['state'], 'evidence'> }
  | { state: 'evidence'; generation: string; refs: string[]; checked: ReviewStamp }

function requirementKey({ query, readings, goalVersion }: ReviewRequirement) {
  return hash('sha256', JSON.stringify([query, readings, goalVersion]))
}

/** 登记与资料复核共用事务时，仍须用当前任务声明重新绑定目标与查询。 */
export const validateLockedRequirement = Effect.fnUntraced(function* (
  requirement: ReviewRequirement,
  checked: CheckedReview,
) {
  const review = yield* CreationReview
  const { generation, proof } = checked
  return (
    !!review &&
    checked.binding === requirementKey(requirement) &&
    (yield* review.validate({ generation, proof, lock: true }))
  )
})

/** 只有原任务、原查询的有效凭据可免去重新检索。复核不重发或恢复原文定位。 */
export const checkRequirement = Effect.fnUntraced(function* (
  requirement: ReviewRequirement,
  budgetMs: number,
  previous?: { generation: string; checked?: ReviewStamp },
): Effect.fn.Return<Outcome, never, CurrentActor> {
  const provider = yield* StepContextProvider
  const review = yield* CreationReview
  if (!provider || !Number.isSafeInteger(budgetMs) || budgetMs <= 0) {
    return { state: 'unavailable' }
  }
  const key = requirementKey(requirement)
  if (
    previous &&
    (previous.checked?.binding !== key || previous.checked.generation !== previous.generation)
  ) {
    return { state: 'stale' }
  }
  if (previous?.checked?.proof) {
    const { generation, proof } = previous.checked
    if (!review) {
      return { state: 'unavailable' }
    }
    const valid = yield* review.validate({ generation, proof, lock: false }).pipe(
      Effect.timeoutOrElse({ duration: budgetMs, orElse: () => Effect.succeed(null) }),
      Effect.catch(() => Effect.succeed(null)),
    )
    return valid
      ? { state: 'evidence', generation, refs: [], checked: previous.checked }
      : { state: valid === null ? 'unavailable' : 'stale' }
  }
  const result = yield* provider
    .check({
      query: requirement.query,
      readings: requirement.readings,
      budgetMs,
      previousGeneration: previous?.generation,
    })
    .pipe(
      Effect.timeoutOrElse({ duration: budgetMs, orElse: () => Effect.succeed(null) }),
      Effect.catch(() => Effect.succeed(null)),
    )
  if (result?.state !== 'evidence') {
    return { state: result?.state ?? 'unavailable' }
  }
  const { generation, ref, proof } = result
  const refs = result.refs ?? (ref ? [ref] : [])
  if (
    !generation ||
    generation.length > 256 ||
    !ref ||
    refs[0] !== ref ||
    refs.length > 8 ||
    new Set(refs).size !== refs.length ||
    refs.some((item) => typeof item !== 'string' || !item.length || item.length > 4096)
  ) {
    return { state: 'unavailable' }
  }
  if (previous && previous.generation !== generation) {
    return { state: 'stale' }
  }
  // 只提供原文定位的替代引擎仍可服务只读步骤，不能为强一致写入签发确认。
  const checked = review
    ? checkedReview.safeParse({ generation, proof, binding: key }).data
    : undefined
  return {
    state: 'evidence',
    generation,
    refs: [...refs],
    checked: checked ?? { generation, binding: key },
  }
})

/** 交付新草稿前占住操作号。普通创建服务无需依赖助手模块，也能拒绝降级为旧协议。 */
export const reserveCreation = Effect.fnUntraced(function* (
  kind: Kind,
  operationId: string,
  runId: string,
) {
  const { reservationScope: scope, key, session } = yield* binding(kind, operationId)
  yield* (yield* IdempotencyService).execute(
    { scope, key, payload: { runId, session } },
    Effect.succeed({ status: 200, body: { reserved: true } }),
  )
})

/** 已锁定当前主体和表单任务。在真正发出新增前冻结整份人工确认，不写入业务数据。 */
export const confirmCreation = Effect.fnUntraced(function* (
  kind: Kind,
  operationId: string,
  runId: string,
  input: unknown,
  expiresAt: Temporal.Instant,
  permission: Permission,
  reference?: ReviewProof,
) {
  const { scope, reservationScope, confirmationScope, key, session, actor } = yield* binding(
    kind,
    operationId,
  )
  if (yield* readEntry(scope, key)) {
    return yield* expired()
  }
  const idempotency = yield* IdempotencyService
  // 消费草稿占位和登记确认必须同事务，任一步失败都保留原占位。
  yield* idempotency.execute(
    { scope: reservationScope, key, payload: { runId, session } },
    Effect.fail(expired()),
  )
  const { response } = yield* idempotency.execute(
    {
      scope: confirmationScope,
      key,
      payload: confirmedPayload(actor, session, runId, input, reference),
    },
    Effect.succeed({
      status: 200,
      body: { expiresAt: expiresAt.toString(), permission, reference },
    }),
  )
  if (!confirmation.safeParse(response.body).success) {
    return yield* expired()
  }
  const db = yield* DbService
  const [consumed] = yield* db.use((d) =>
    d
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.scope, reservationScope),
          eq(idempotencyKeys.key, key),
          eq(idempotencyKeys.status, 'succeeded'),
        ),
      )
      .returning({ id: idempotencyKeys.id }),
  )
  if (!consumed) {
    return yield* expired()
  }
})

/** 关闭跟踪后，已在网络中但尚未写入的请求也不能再创建记录。保留原业务回执供核查。 */
export const closeCreation = Effect.fnUntraced(function* (kind: Kind, operationId: string) {
  const { confirmationScope: scope, key } = yield* binding(kind, operationId)
  const db = yield* DbService
  const now = yield* currentInstant
  const closed = { closed: true }
  if (yield* readEntry(scope, key)) {
    yield* db.use((d) =>
      d
        .update(idempotencyKeys)
        .set({ responseBody: closed, updatedAt: now })
        .where(and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key))),
    )
  } else {
    // 兼容旧版只有操作号、没有提交前确认的回执。
    yield* (yield* IdempotencyService).execute(
      { scope, key, payload: closed },
      Effect.succeed({ status: 200, body: closed }),
    )
  }
})

export const readCreation = Effect.fnUntraced(function* (
  kind: Kind,
  operationId: string,
  runId?: string,
) {
  const { scope, key, session } = yield* binding(kind, operationId)
  const row = yield* readEntry(scope, key)
  const result = row?.status === 'succeeded' ? receipt.safeParse(row.body).data : undefined
  return result && result.session === session && result.runId === runId ? result : null
})

/** 仅在主体与任务锁内处理已过期的等待态。确认或业务收据任一存在，均不可断言未提交。 */
export const closeUnsubmittedCreation = Effect.fnUntraced(function* (
  kind: Kind,
  operationId: string,
) {
  const { scope, confirmationScope, key } = yield* binding(kind, operationId)
  // 已过期的回执不能核实保存，但只要仍在账本中，就不能声称从未提交。
  const db = yield* DbService
  const [entry] = yield* db.use((d) =>
    d
      .select({ id: idempotencyKeys.id })
      .from(idempotencyKeys)
      .where(
        and(
          inArray(idempotencyKeys.scope, [confirmationScope, scope]),
          eq(idempotencyKeys.key, key),
        ),
      )
      .limit(1)
      .for('update'),
  )
  if (entry) {
    return false
  }
  yield* closeCreation(kind, operationId)
  return true
})
