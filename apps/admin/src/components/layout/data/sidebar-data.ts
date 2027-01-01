import { approvalNavItems } from '@/app/modules/approvals.gen'
import { contextEngineNavGroups } from '@/app/modules/context-engine.gen'
import { enterpriseIdentityNavItems } from '@/app/modules/enterprise-identity.gen'
import { taskCenterPermissions } from '@/app/modules/exports.gen'
import { m } from '@/paraglide/messages.js'
import {
  Activity,
  Blocks,
  BookOpen,
  Bot,
  Building2,
  ClipboardCheck,
  Download,
  FileCheck,
  FileSearch,
  FolderOpen,
  LayoutDashboard,
  LayoutGrid,
  Megaphone,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Users,
  Webhook,
} from 'lucide-react'

import { isPermission } from '@verluma/contract/permissions'

import { type NavLink, type SidebarData } from '../types'

function optionalItem(permission: string, item: Omit<NavLink, 'permission'>): NavLink[] {
  return isPermission(permission) ? [{ ...item, permission }] : []
}

export const sidebarData: SidebarData = {
  user: {
    name: m.user_signed_out(),
    username: null,
    avatarUrl: '',
  },
  teams: [],
  navGroups: [
    {
      id: 'workspace',
      title: m.nav_group_workspace(),
      icon: LayoutGrid,
      items: [
        ...optionalItem('ai:use', {
          title: m.nav_ai_agent(),
          url: '/ai-agent',
          icon: Bot,
        }),
        {
          title: m.nav_overview(),
          url: '/dashboard',
          icon: LayoutDashboard,
        },
      ],
    },
    {
      id: 'organization',
      title: m.nav_group_organization(),
      icon: ShieldCheck,
      items: [
        {
          title: m.nav_users(),
          url: '/system/users',
          icon: Users,
          permission: 'user:read',
        },
        {
          title: m.nav_roles(),
          url: '/system/roles',
          icon: Shield,
          permission: 'role:read',
        },
        ...optionalItem('department:read', {
          title: m.nav_departments(),
          url: '/system/departments',
          icon: Building2,
        }),
        ...enterpriseIdentityNavItems(),
      ],
    },
    {
      id: 'system',
      title: m.nav_group_system(),
      icon: Blocks,
      items: [
        {
          title: m.nav_dicts(),
          url: '/system/dicts',
          icon: BookOpen,
          permission: 'dict:read',
        },
        {
          title: m.nav_params(),
          url: '/system/params',
          icon: SlidersHorizontal,
          permission: 'param:read',
        },
        {
          title: m.nav_resources(),
          url: '/system/resources',
          icon: FolderOpen,
          permission: 'resource:read',
        },
        ...(taskCenterPermissions.length > 0
          ? [
              {
                title: m.nav_exports(),
                url: '/system/exports',
                icon: Download,
                permission: taskCenterPermissions,
              },
            ]
          : []),
        {
          title: m.nav_notices(),
          url: '/system/notices',
          icon: Megaphone,
          permission: 'notice:read',
        },
      ],
    },
    {
      id: 'approvals',
      title: m.nav_group_approvals(),
      icon: ClipboardCheck,
      items: approvalNavItems(),
    },
    {
      id: 'security',
      title: m.nav_group_security(),
      icon: ShieldCheck,
      items: [
        {
          title: m.nav_audit_logs(),
          url: '/system/audit-logs',
          icon: FileCheck,
          permission: 'audit:read',
        },
        ...optionalItem('ai:audit:read', {
          title: m.nav_ai_audit(),
          url: '/audit/ai',
          icon: FileSearch,
        }),
      ],
    },
    {
      id: 'operations',
      title: m.nav_group_operations(),
      icon: Activity,
      items: [
        ...optionalItem('ops:read', {
          title: m.nav_ops_monitor(),
          url: '/system/ops-monitor',
          icon: Activity,
        }),
        ...optionalItem('ops:read', {
          title: m.nav_webhooks(),
          url: '/system/webhooks',
          icon: Webhook,
        }),
      ],
    },
    ...contextEngineNavGroups(),
    {
      id: 'examples',
      title: m.nav_group_examples(),
      icon: Sparkles,
      items: [
        {
          id: 'table-examples',
          title: m.nav_example_tables(),
          icon: Table2,
          devOnly: true,
          items: [
            {
              title: m.nav_example(),
              url: '/example',
            },
          ],
        },
      ],
    },
  ],
}
