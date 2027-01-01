import { Context, type Effect } from 'effect'

import type { AuthzService } from '#infra/authz.layer'
import type { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { SessionStoreService } from '#infra/session-store'
import type { AppError } from '#shared/errors'
import type { CurrentActor } from '#shared/request-context'
import type { AiMemoryState, ChangeAiMemory } from '@verluma/contract'

type UserServices = DbService | AuthzService | CurrentActor | SessionStoreService
export type Preference = NonNullable<AiMemoryState['preference']>
type MemoryCandidate = { document: string; version: number; preference: Preference }

export interface PersonalMemoryPort {
  get: Effect.Effect<AiMemoryState, AppError, UserServices | HatchetService>
  change: (
    request: ChangeAiMemory,
  ) => Effect.Effect<AiMemoryState, AppError, UserServices | HatchetService>
  recall: (
    policy: string,
    preferences: readonly Preference[],
  ) => Effect.Effect<MemoryCandidate | undefined, never, UserServices>
  validate: (
    candidate: MemoryCandidate,
    policy: string,
  ) => Effect.Effect<string | undefined, never, UserServices>
  command: (intent: string) => Effect.Effect<string, AppError, UserServices | HatchetService>
  synchronize: (
    document?: string,
  ) => Effect.Effect<{ processed: number }, AppError, DbService | AuthzService>
}

export const PersonalMemory = Context.Reference<PersonalMemoryPort | undefined>(
  '@verluma/api/PersonalMemory',
  {
    defaultValue: () => undefined,
  },
)

export const noMemory: AiMemoryState = {
  available: false,
  enabled: false,
  version: 0,
  preference: null,
  status: 'empty',
  cleanupPending: false,
}
