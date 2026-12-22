import process from 'node:process'

import { Context, type Effect } from 'effect'

import type { AppError } from '#shared/errors'

export function newProposalsEnabled() {
  return process.env['AGENT_WRITES'] === 'enabled'
}
export function reviewEnabled() {
  return newProposalsEnabled() || process.env['AGENT_WRITES'] === 'drain'
}
export class DelegationCheck extends Context.Service<
  DelegationCheck,
  (value: unknown, actorId: string, client: string) => Effect.Effect<void, AppError>
>()('@verluma/api/DelegationCheck') {}
