import { m } from '@/paraglide/messages.js'
import {
  Activity,
  Blocks,
  BookOpen,
  Building2,
  Download,
  FileCheck,
  FolderOpen,
  LayoutDashboard,
  LayoutGrid,
  Megaphone,
  MonitorSmartphone,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Users,
  Webhook,
} from 'lucide-react'

import { type SidebarData } from '../types'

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
        {
          title: m.nav_overview(),
          url: '/',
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
        {
          title: m.nav_departments(),
          url: '/system/departments',
          icon: Building2,
          permission: 'department:read',
        },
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
        {
          title: m.nav_sessions(),
          url: '/system/sessions',
          icon: MonitorSmartphone,
          permission: 'session:read',
        },
        {
          title: m.nav_exports(),
          url: '/system/exports',
          icon: Download,
          permission: 'export:read',
        },
        {
          title: m.nav_notices(),
          url: '/system/notices',
          icon: Megaphone,
          permission: 'notice:read',
        },
      ],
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
        {
          title: m.nav_ai_audit(),
          url: '/audit/ai',
          icon: Sparkles,
          permission: 'ai:audit:read',
        },
      ],
    },
    {
      id: 'operations',
      title: m.nav_group_operations(),
      icon: Activity,
      items: [
        {
          title: m.nav_ops_monitor(),
          url: '/system/ops-monitor',
          icon: Activity,
          permission: 'ops:read',
        },
        {
          title: m.nav_webhooks(),
          url: '/system/webhooks',
          icon: Webhook,
          permission: 'ops:read',
        },
      ],
    },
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
