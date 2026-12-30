import { Effect } from 'effect'
import { z } from 'zod'

import { AuthzService } from '#infra/authz.layer'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope/access'
import { resolveDataScope } from '#shared/data-scope/plan'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import { GLOBAL_RESOURCE } from '@verluma/authz'
import { isPermission } from '@verluma/contract/permissions'

import { AI_ORG_METRICS, AiOrgMetricSchema, AiOrgMetricRangeSchema } from './ai.logic.ts'
import { queryOrgMetricsRepo } from './ai.repo.ts'

const OrgMetricsInputSchema = z.strictObject({
  metric: AiOrgMetricSchema,
  range: AiOrgMetricRangeSchema,
})

export const queryOrgMetricsForAi = Effect.fn('ai.queryOrgMetrics')(function* (
  input: z.input<typeof OrgMetricsInputSchema>,
) {
  const parsed = OrgMetricsInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR', undefined, { message: '工具参数无效' })
  }
  const { metric, range } = parsed.data
  if (metric === 'users_by_department' && !isPermission('department:read')) {
    return yield* appError('NOT_FOUND', { resource: '部门统计' })
  }
  const definition = AI_ORG_METRICS[metric]
  const actor = yield* CurrentActor
  const authz = yield* AuthzService
  const allowed = yield* authz.evaluateAllowedActions(
    toAuthzPrincipalSlice(actor),
    GLOBAL_RESOURCE,
    [...definition.requiredPermissions],
  )
  for (const permission of definition.requiredPermissions) {
    if (!allowed.includes(permission)) {
      return yield* appError('FORBIDDEN', { action: permission })
    }
  }
  const until = yield* currentInstant
  const since = until.subtract({ hours: { '7d': 7, '30d': 30, '90d': 90 }[range] * 24 })
  const scope = resolveDataScope(actor, definition.requiredPermissions)
  const rows = yield* queryOrgMetricsRepo(metric, scope, since, until)
  return {
    metric,
    ...(metric === 'audit_by_action' && { range }),
    countUnit: definition.countUnit,
    total: rows[0]?.total ?? 0,
    items: rows.map(({ total: _total, ...item }) => item),
  }
})
