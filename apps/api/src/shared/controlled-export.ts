import { Context, type Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { AppError } from '#shared/errors'
import type { CurrentActor } from '#shared/request-context'
import type { RecordStatus, ExportJobStatus } from '@verluma/contract'

type ExportEffect<A> = Effect.Effect<
  A,
  AppError,
  DbService | AuditService | HatchetService | CurrentActor
>
export class ProposalExports extends Context.Service<
  ProposalExports,
  {
    accept: (diff: {
      status: RecordStatus
      keyword: string
      digest: string
    }) => ExportEffect<string>
    status: (id: string) => ExportEffect<ExportJobStatus | null>
  }
>()('@verluma/api/ProposalExports') {}
