import { Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { AuthzService } from '#infra/authz.layer'
import type { DbService } from '#infra/db.layer'
import type { HatchetService } from '#infra/hatchet.layer'
import type { ApprovalBusinessRegistration } from '#shared/approval-bindings'

import { bindFullUserExportRepo, findExportJobByIdRepo } from './repo.ts'
import {
  finishUnapprovedExport,
  executeFullUserExportApproval,
  prepareFullUserExportApproval,
} from './service.ts'

export const fullUserExportApprovalRegistration: ApprovalBusinessRegistration = {
  businessType: 'export.users.full',
  make: Effect.gen(function* () {
    const context = yield* Effect.context<
      AuditService | AuthzService | DbService | HatchetService
    >()
    return {
      businessIdFormat: 'uuid',
      fields: ['rowCount'],
      prepare: (input) => prepareFullUserExportApproval(input).pipe(Effect.provideContext(context)),
      bind: (input) => bindFullUserExportRepo(input).pipe(Effect.provideContext(context)),
      snapshotDeadline: (input) =>
        findExportJobByIdRepo(input.businessId).pipe(
          Effect.map((job) =>
            job?.status === 'pending' &&
            job.stage === 'approval' &&
            job.approvalId === input.instanceId &&
            job.snapshotDigest === input.businessVersion
              ? job.snapshotExpiresAt
              : null,
          ),
          Effect.provideContext(context),
        ),
      execute: (input) =>
        input.result === 'approved'
          ? executeFullUserExportApproval(input).pipe(Effect.provideContext(context))
          : finishUnapprovedExport({ ...input, result: input.result }).pipe(
              Effect.provideContext(context),
            ),
    } satisfies Effect.Success<ApprovalBusinessRegistration['make']>
  }),
}
