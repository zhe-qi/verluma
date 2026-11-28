import {
  Activity,
  BookOpen,
  Building2,
  Download,
  FileCheck,
  FolderOpen,
  LayoutDashboard,
  Megaphone,
  MonitorSmartphone,
  Settings,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Users,
  Webhook,
} from 'lucide-react'

import { type SidebarData } from '../types'

export const sidebarData: SidebarData = {
  user: {
    name: '未登录',
    username: null,
    avatarUrl: '',
  },
  teams: [],
  navGroups: [
    {
      title: '工作台',
      items: [
        {
          title: '概览看板',
          url: '/',
          icon: LayoutDashboard,
        },
        {
          title: '黄金 CRUD 样板',
          url: '/example',
          icon: Sparkles,
          devOnly: true,
        },
      ],
    },
    {
      title: '组织与权限',
      items: [
        {
          title: '用户管理',
          url: '/system/users',
          icon: Users,
          permission: 'user:read',
        },
        {
          title: '角色权限',
          url: '/system/roles',
          icon: Shield,
          permission: 'role:read',
        },
        {
          title: '组织部门',
          url: '/system/departments',
          icon: Building2,
          permission: 'department:read',
        },
      ],
    },
    {
      title: '系统管理',
      items: [
        {
          title: '字典管理',
          url: '/system/dicts',
          icon: BookOpen,
          permission: 'dict:read',
        },
        {
          title: '系统参数',
          url: '/system/params',
          icon: SlidersHorizontal,
          permission: 'param:read',
        },
        {
          title: '资源文件',
          url: '/system/resources',
          icon: FolderOpen,
          permission: 'resource:read',
        },
        {
          title: '在线会话',
          url: '/system/sessions',
          icon: MonitorSmartphone,
          permission: 'session:read',
        },
        {
          title: '审计日志',
          url: '/system/audit-logs',
          icon: FileCheck,
          permission: 'audit:read',
        },
        {
          title: '导入导出',
          url: '/system/exports',
          icon: Download,
          permission: 'export:read',
        },
        {
          title: '通知公告',
          url: '/system/notices',
          icon: Megaphone,
          permission: 'notice:read',
        },
      ],
    },
    {
      title: '系统运维',
      items: [
        {
          title: '运行与缓存监控',
          url: '/system/ops-monitor',
          icon: Activity,
          permission: 'ops:read',
        },
        {
          title: 'Webhook 回调',
          url: '/system/webhooks',
          icon: Webhook,
          permission: 'ops:read',
        },
      ],
    },
    {
      title: '个人中心',
      items: [
        {
          title: '偏好设置',
          url: '/settings',
          icon: Settings,
        },
      ],
    },
  ],
}
