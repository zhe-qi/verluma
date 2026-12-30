import type { ProposedChange } from '@verluma/contract'

export const NOTICE_PROPOSAL_PERMISSIONS = ['notice:read', 'notice:write'] as const

export function requiredActions(kind: ProposedChange['kind'], reviewer: boolean) {
  switch (kind) {
    case 'notice':
      return [...NOTICE_PROPOSAL_PERMISSIONS]
    case 'item':
      return ['dict:read', 'dict:write']
    case 'export':
      return ['dict:read', 'export:create', 'export:read']
    case 'disable':
      return [
        'user:read',
        'user:write',
        'approval:read',
        reviewer ? 'approval:vote' : 'approval:start',
      ]
  }
}
