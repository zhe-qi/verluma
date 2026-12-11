import { Effect } from 'effect'

import type { AuditService } from '#infra/audit.layer'
import type { AuthzService } from '#infra/authz.layer'
import type { DbService } from '#infra/db.layer'
import type { ApprovalBusinessRegistration } from '#shared/approval-bindings'

import { executeNoticeApproval, prepareNoticeApproval } from './service.ts'

export const noticeApprovalRegistration: ApprovalBusinessRegistration = {
  businessType: 'notice.publish',
  make: Effect.gen(function* () {
    const context = yield* Effect.context<AuditService | AuthzService | DbService>()
    return {
      businessIdFormat: 'uuid',
      fields: [],
      prepare: (input) => prepareNoticeApproval(input).pipe(Effect.provideContext(context)),
      execute: (input) =>
        input.result === 'approved'
          ? executeNoticeApproval(input).pipe(Effect.provideContext(context))
          : Effect.void,
    } satisfies Effect.Success<ApprovalBusinessRegistration['make']>
  }),
}
