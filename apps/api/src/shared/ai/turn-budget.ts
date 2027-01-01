import { Context, Effect } from 'effect'

import { StepContextProvider } from '../context-provider.ts'

/** 一次流共用。只在同步段领取额度，SDK 并行执行工具时不能重复领用。 */
export function createTurnBudget(
  timeoutMs: number,
  maxSteps: number,
  now = () => performance.now(),
) {
  const deadline = now() + timeoutMs
  const remainingMs = () => Math.max(0, Math.floor(deadline - now()))
  const usage = { tools: 0, searches: 0, candidates: 0, rounds: 0, bytes: 0, denied: 0 }
  // 本地原文不会发往模型。全量扫描的下一批要重新装入前缀，按峰值限内存，按增量计候选。
  let candidates = 1024
  let rounds = 3
  let bytes = 1_048_576
  return {
    remainingMs,
    usage,
    takeTool() {
      if (!remainingMs() || usage.tools >= maxSteps * 4) {
        usage.denied++
        return false
      }
      usage.tools++
      return true
    },
    reserve(global: boolean) {
      const deadlineMs = Math.min(remainingMs(), global ? 15_000 : 5000)
      const count = Math.min(candidates, global ? 256 : 192)
      const turns = Math.min(rounds, global ? 1 : 3)
      const capacity = Math.min(bytes, global ? 1_048_576 : 65_536)
      if (deadlineMs < 1 || count < 1 || turns < 1 || capacity < 128) {
        usage.denied++
        return
      }
      candidates -= count
      rounds -= turns
      bytes -= capacity
      usage.searches++
      let settled = false
      return {
        budget: {
          maxBytes: capacity,
          maxTokens: capacity,
          candidates: count,
          rounds: turns,
          deadlineMs,
          maxCostCny: '0',
        },
        // 中断和无计量失败不退还本轮额度。供应商账本及模型 Token 仍各自由原预留方结算。
        settle(meter: { bytes: number; rounds: number; candidates: number }) {
          if (settled) {
            return
          }
          settled = true
          usage.bytes += meter.bytes
          usage.candidates += meter.candidates
          usage.rounds += meter.rounds
          bytes += global ? capacity : Math.max(0, capacity - meter.bytes)
          candidates += Math.max(0, count - meter.candidates)
          rounds += Math.max(0, turns - Math.max(1, meter.rounds))
        },
      }
    },
  }
}

export const AiTurnBudget = Context.Reference<
  { intent: string; budget: ReturnType<typeof createTurnBudget> } | undefined
>('@verluma/api/AiTurnBudget', { defaultValue: () => undefined })

// 资料前提与会话内的直接查询共用同一份候选和轮次。替代提供方无用量回传时保守保留预留。
export function withStepBudget(budget: ReturnType<typeof createTurnBudget>) {
  return Effect.updateService(
    StepContextProvider,
    (provider) =>
      provider && {
        check: Effect.fnUntraced(function* (request) {
          const lease = budget.reserve(false)
          if (!lease) {
            return { state: 'unavailable' as const }
          }
          return yield* provider.check({
            ...request,
            budgetMs: Math.min(request.budgetMs, lease.budget.deadlineMs),
            limits: lease.budget,
            account: (meter) => lease.settle(meter),
          })
        }),
      },
  )
}
