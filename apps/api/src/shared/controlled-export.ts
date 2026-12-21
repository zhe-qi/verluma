import { Context, type Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { AppError, CapacityUnavailable } from '#shared/errors'
import type { CurrentActor } from '#shared/request-context'
import type { RecordStatus, ExportJobStatus } from '@verluma/contract'

type ExportEffect<A, E = never> = Effect.Effect<
  A,
  AppError | E,
  DbService | AuditService | HatchetService | CurrentActor
>
export class ProposalExports extends Context.Service<
  ProposalExports,
  {
    accept: (diff: {
      status: RecordStatus
      keyword: string
      digest: string
    }) => ExportEffect<string, CapacityUnavailable>
    status: (id: string) => ExportEffect<ExportJobStatus | null>
  }
>()('@verluma/api/ProposalExports') {}
