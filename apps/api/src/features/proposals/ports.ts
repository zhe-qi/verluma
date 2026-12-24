import process from 'node:process'

import { Context, type Effect } from 'effect'

import type { DbService } from '#infra/db.layer'
import type { SessionStoreService } from '#infra/session-store'
import type { AppError } from '#shared/errors'
import type { ProposedChange } from '@verluma/contract'

export function newProposalsEnabled() {
  return process.env['AGENT_WRITES'] === 'enabled'
}
export function reviewEnabled() {
  return newProposalsEnabled() || process.env['AGENT_WRITES'] === 'drain'
}
export class DelegationCheck extends Context.Service<
  DelegationCheck,
  (
    value: unknown,
    actorId: string,
    client: string,
    kind: ProposedChange['kind'],
  ) => Effect.Effect<unknown, AppError, DbService | SessionStoreService>
>()('@verluma/api/DelegationCheck') {}
