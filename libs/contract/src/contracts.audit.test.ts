import { describe, expect, expectTypeOf, it } from 'vitest'

import {
  collectAuditedRoutes,
  NON_ROUTE_AUDIT_EVENTS,
  type AuditedRouteEvent,
} from './core/audit.ts'
import { adminContract } from './domains.gen.ts'

describe('管理端契约审计', () => {
  it('管理端审计路由和非路由事件保留历史键与资源归属', () => {
    const expected = [
      { route: 'ai.continueRun', resourceType: 'ai_run', action: 'ai:reconcile-dict-save' },
      { route: 'ai.finishFormRun', resourceType: 'ai_run', action: 'ai:reconcile-notice-save' },
      { route: 'ai.submitDisableSelection', resourceType: 'proposal', action: 'proposal:submit' },
      {
        route: 'approvals.deleteDraft',
        resourceType: 'approval_definition',
        action: 'approval:delete-draft',
      },
      {
        route: 'approvals.publish',
        resourceType: 'approval_definition',
        action: 'approval:publish',
      },
      { route: 'approvals.remind', resourceType: 'approval_instance', action: 'approval:remind' },
      { route: 'approvals.retry', resourceType: 'approval_instance', action: 'approval:retry' },
      {
        route: 'approvals.saveDraft',
        resourceType: 'approval_definition',
        action: 'approval:save-draft',
      },
      {
        route: 'approvals.setActive',
        resourceType: 'approval_definition',
        action: 'approval:set-active',
      },
      { route: 'approvals.start', resourceType: 'approval_instance', action: 'approval:start' },
      { route: 'approvals.vote', resourceType: 'approval_instance', action: 'approval:vote' },
      {
        route: 'approvals.withdraw',
        resourceType: 'approval_instance',
        action: 'approval:withdraw',
      },
      { route: 'auth.changePassword', resourceType: 'user', action: 'auth:change-password' },
      {
        route: 'auth.revokeOtherSessions',
        resourceType: 'user',
        action: 'auth:revoke-other-sessions',
      },
      { route: 'auth.revokeSession', resourceType: 'user', action: 'auth:revoke-session' },
      { route: 'auth.updateProfile', resourceType: 'user', action: 'auth:update-profile' },
      { route: 'auth.verifyStepUp', resourceType: 'user', action: 'auth:verify-step-up' },
      {
        route: 'contextEngine.createDocument',
        resourceType: 'context_document',
        action: 'context-engine:create-document',
      },
      {
        route: 'contextEngine.rebuild',
        resourceType: 'context_document',
        action: 'context-engine:rebuild',
      },
      {
        route: 'contextEngine.revoke',
        resourceType: 'context_document',
        action: 'context-engine:revoke',
      },
      {
        route: 'contextEngine.setAudience',
        resourceType: 'context_document',
        action: 'context-engine:set-audience',
      },
      {
        route: 'contextEngine.setEnabled',
        resourceType: 'context_document',
        action: 'context-engine:set-enabled',
      },
      {
        route: 'contextEngine.submit',
        resourceType: 'context_document',
        action: 'context-engine:submit',
      },
      {
        route: 'contextEngine.upload',
        resourceType: 'context_document',
        action: 'context-engine:upload',
      },
      { route: 'departments.create', resourceType: 'department', action: 'department:create' },
      { route: 'departments.remove', resourceType: 'department', action: 'department:delete' },
      { route: 'departments.update', resourceType: 'department', action: 'department:update' },
      { route: 'dicts.create', resourceType: 'dict_type', action: 'dict:create' },
      { route: 'dicts.createItem', resourceType: 'dict_item', action: 'dict:item-create' },
      { route: 'dicts.moveItem', resourceType: 'dict_item', action: 'dict:item-move' },
      { route: 'dicts.remove', resourceType: 'dict_type', action: 'dict:delete' },
      { route: 'dicts.removeItem', resourceType: 'dict_item', action: 'dict:item-delete' },
      { route: 'dicts.update', resourceType: 'dict_type', action: 'dict:update' },
      { route: 'dicts.updateItem', resourceType: 'dict_item', action: 'dict:item-update' },
      {
        route: 'enterpriseIdentity.approveRecovery',
        resourceType: 'user',
        action: 'enterprise:recover-factor',
      },
      {
        route: 'enterpriseIdentity.connect',
        resourceType: 'enterprise_connector',
        action: 'enterprise:connect',
      },
      {
        route: 'enterpriseIdentity.rotate',
        resourceType: 'enterprise_connector',
        action: 'enterprise:rotate',
      },
      { route: 'exports.cancel', resourceType: 'export_job', action: 'export:cancel' },
      { route: 'exports.create', resourceType: 'export_job', action: 'export:create' },
      { route: 'exports.createUsers', resourceType: 'export_job', action: 'export:create' },
      { route: 'imports.cancel', resourceType: 'import_job', action: 'import:cancel' },
      { route: 'imports.confirm', resourceType: 'import_job', action: 'import:confirm' },
      { route: 'imports.preflight', resourceType: 'import_job', action: 'import:preflight' },
      { route: 'notices.create', resourceType: 'notice', action: 'notice:create' },
      { route: 'notices.publish', resourceType: 'notice', action: 'notice:publish' },
      { route: 'notices.remove', resourceType: 'notice', action: 'notice:delete' },
      { route: 'notices.revoke', resourceType: 'notice', action: 'notice:revoke' },
      { route: 'notices.update', resourceType: 'notice', action: 'notice:update' },
      {
        route: 'ops.invalidateAuthzCache',
        resourceType: 'ops_cache',
        action: 'ops:cache_invalidate',
      },
      { route: 'ops.purgeCacheByPrefix', resourceType: 'ops_cache', action: 'ops:cache_purge' },
      {
        route: 'ops.reconcileWebhooks',
        resourceType: 'webhook_event',
        action: 'ops:webhook_reconcile',
      },
      {
        route: 'ops.replayWebhookEvent',
        resourceType: 'webhook_event',
        action: 'ops:webhook_replay',
      },
      { route: 'params.create', resourceType: 'param', action: 'param:create' },
      { route: 'params.remove', resourceType: 'param', action: 'param:delete' },
      { route: 'params.update', resourceType: 'param', action: 'param:update' },
      { route: 'resources.remove', resourceType: 'resource', action: 'resource:delete' },
      { route: 'roles.assignMembers', resourceType: 'role', action: 'role:assign-members' },
      { route: 'roles.create', resourceType: 'role', action: 'role:create' },
      { route: 'roles.remove', resourceType: 'role', action: 'role:delete' },
      { route: 'roles.removeMembers', resourceType: 'role', action: 'role:remove-members' },
      { route: 'roles.update', resourceType: 'role', action: 'role:update' },
      { route: 'users.assignRoles', resourceType: 'user', action: 'user:assign-roles' },
      { route: 'users.batchRemove', resourceType: 'user', action: 'user:batch-delete' },
      { route: 'users.batchStatus', resourceType: 'user', action: 'user:batch-status' },
      { route: 'users.create', resourceType: 'user', action: 'user:create' },
      { route: 'users.remove', resourceType: 'user', action: 'user:delete' },
      { route: 'users.resetPassword', resourceType: 'user', action: 'user:reset-password' },
      {
        route: 'users.revokeAllSessions',
        resourceType: 'user',
        action: 'user:revoke-all-sessions',
      },
      { route: 'users.revokeSession', resourceType: 'user', action: 'user:revoke-session' },
      { route: 'users.update', resourceType: 'user', action: 'user:update' },
    ] as const
    const nonRoute = [
      { resourceType: 'audit_log', action: 'audit:cleanup' },
      { resourceType: 'business_skill', action: 'external:access' },
      { resourceType: 'dict_item', action: 'external:access' },
      { resourceType: 'dict_type', action: 'external:access' },
      { resourceType: 'dict_type', action: 'printing:dict-items' },
      { resourceType: 'export_job', action: 'export:complete' },
      { resourceType: 'external', action: 'external:access' },
      { resourceType: 'notice', action: 'external:access' },
      { resourceType: 'passkey', action: 'passkey:delete' },
      { resourceType: 'passkey', action: 'passkey:register' },
      { resourceType: 'passkey', action: 'passkey:update' },
      { resourceType: 'role', action: 'external:access' },
    ] as const
    expectTypeOf<AuditedRouteEvent>().toEqualTypeOf<(typeof expected)[number]>()
    expectTypeOf<(typeof NON_ROUTE_AUDIT_EVENTS)[number]>().toEqualTypeOf<
      (typeof nonRoute)[number]
    >()
    const routes = collectAuditedRoutes(adminContract).sort((a, b) =>
      a.route.localeCompare(b.route),
    )
    expect(
      routes.map(({ route, resourceType, action }) => ({ route, resourceType, action })),
    ).toEqual(expected)
    expect(
      NON_ROUTE_AUDIT_EVENTS.toSorted(
        (a, b) => a.resourceType.localeCompare(b.resourceType) || a.action.localeCompare(b.action),
      ),
    ).toEqual(nonRoute)
  })
})
