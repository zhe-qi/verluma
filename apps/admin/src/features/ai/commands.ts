import { evaluateUserPermission, type AuthzSubject } from '@/components/can'
import { m } from '@/paraglide/messages.js'

import { isPermission } from '@verluma/contract/permissions'

type Command = {
  readonly id: string
  readonly pathname: string
  readonly label: () => string
  readonly permission: string | readonly string[]
  readonly mode: 'submit' | 'prefill'
  readonly text?: () => string
  readonly followUp?: { tools: readonly string[]; text: () => string }
}

const commands: readonly Command[] = [
  {
    id: 'users',
    pathname: '/system/users',
    label: m.ai_query_users,
    permission: 'user:read',
    mode: 'submit',
    followUp: { tools: ['queryUsers'], text: m.ai_follow_users },
  },
  {
    id: 'departments',
    pathname: '/system/departments',
    label: m.ai_query_departments,
    permission: 'department:read',
    mode: 'submit',
    followUp: {
      tools: ['queryDepartmentLevel', 'queryDepartments'],
      text: m.ai_follow_departments,
    },
  },
  {
    id: 'roles',
    pathname: '/system/roles',
    label: m.ai_query_roles,
    permission: 'role:read',
    mode: 'submit',
  },
  {
    id: 'dicts',
    pathname: '/system/dicts',
    label: m.ai_query_dicts,
    permission: 'dict:read',
    followUp: { tools: ['queryDictTypes'], text: m.ai_follow_dicts },
    mode: 'submit',
  },
  {
    id: 'params',
    pathname: '/system/params',
    label: m.ai_query_params,
    permission: 'param:read',
    mode: 'submit',
  },
  {
    id: 'audit',
    pathname: '/system/audit-logs',
    label: m.ai_query_audit,
    permission: 'audit:read',
    mode: 'submit',
  },
  {
    id: 'dashboard',
    pathname: '/dashboard',
    label: m.ai_query_dashboard,
    permission: 'ai:use',
    mode: 'submit',
    followUp: { tools: ['queryDashboardStats'], text: m.ai_follow_dashboard },
  },
  {
    id: 'ops',
    pathname: '/system/ops-monitor',
    label: m.ai_query_ops,
    permission: 'ops:read',
    mode: 'submit',
  },
  {
    id: 'user-status',
    pathname: '/system/users',
    label: m.ai_write_user,
    permission: ['ai:mutate', 'user:write'],
    mode: 'prefill',
    text: m.ai_template_user,
  },
  {
    id: 'notice',
    pathname: '/system/notices',
    label: m.ai_write_notice,
    permission: ['ai:mutate', 'notice:write'],
    mode: 'prefill',
    text: m.ai_template_notice,
  },
  {
    id: 'dict-item',
    pathname: '/system/dicts',
    label: m.ai_write_dict,
    permission: ['ai:mutate', 'dict:write'],
    mode: 'prefill',
    text: m.ai_template_dict,
  },
  {
    id: 'param',
    pathname: '/system/params',
    label: m.ai_write_param,
    permission: ['ai:mutate', 'param:write'],
    mode: 'prefill',
    text: m.ai_template_param,
  },
  {
    id: 'export',
    pathname: '/system/exports',
    label: m.ai_write_export,
    permission: ['ai:mutate', 'export:create'],
    mode: 'prefill',
    text: m.ai_template_export,
  },
]

export function getAiCommands(user: AuthzSubject | null, pathname: string) {
  if (!evaluateUserPermission(user, 'ai:use')) {
    return []
  }
  return commands
    .filter(({ permission }) => {
      const required = typeof permission === 'string' ? [permission] : permission
      return required.every(
        (action) => isPermission(action) && evaluateUserPermission(user, action),
      )
    })
    .toSorted((a, b) => Number(b.pathname === pathname) - Number(a.pathname === pathname))
}
