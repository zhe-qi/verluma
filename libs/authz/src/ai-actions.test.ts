import { expect, it } from 'vitest'

import {
  createAuthzEvaluator,
  loadDefaultAuthzBundle,
  GLOBAL_RESOURCE,
  type AuthzPrincipalSlice,
} from './evaluator.ts'
it('AI 使用、受控写操作与治理审计分别授权，禁用后全部拒绝', async () => {
  const evaluator = createAuthzEvaluator(await loadDefaultAuthzBundle())
  const principal: AuthzPrincipalSlice = {
    id: 'ai-member',
    isSuperAdmin: false,
    isDisabled: false,
    roles: [{ id: 'ai-role', code: 'member', permissions: ['ai:use'] }],
  }
  const actions = ['ai:use', 'ai:mutate', 'ai:audit:read'] as const
  expect(evaluator.evaluateAllowedActions(principal, GLOBAL_RESOURCE, actions)).toEqual(['ai:use'])
  const auditor = {
    ...principal,
    roles: [{ id: 'ai-auditor', code: 'auditor', permissions: ['ai:audit:read'] }] as const,
  }
  expect(
    evaluator.evaluateAllowedActions(auditor, GLOBAL_RESOURCE, [...actions, 'audit:read']),
  ).toEqual(['ai:audit:read'])
  expect(
    evaluator.evaluateAllowedActions({ ...principal, isDisabled: true }, GLOBAL_RESOURCE, actions),
  ).toEqual([])
})
