import { Context, Effect } from 'effect'

import type { DbService } from '#infra/db.layer'
import type { AppError } from '#shared/errors'

/** 仅已撤回的审批允许取消其绑定业务。模块裁剪后不能推定存量申请已撤回。 */
export const ApprovalWithdrawn = Context.Reference<
  (instanceId: string) => Effect.Effect<boolean, AppError, DbService>
>('@verluma/api/ApprovalWithdrawn', { defaultValue: () => () => Effect.succeed(false) })
