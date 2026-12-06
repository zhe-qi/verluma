import { z } from 'zod'

export interface ActionMetadata {
  readonly label: string
  readonly group: string
  readonly mutating: boolean
}

/**
 * 全仓权限点唯一真理源（SSOT）。
 * - 零 Node / WASM 依赖，位于 `@verluma/contract` 底座，避免 `@verluma/contract` 与 `@verluma/authz` 循环依赖；
 * - 供 `@verluma/contract`（`adminProcedure` / `clientProcedure` 编译期强校验）、`@verluma/authz`（生成 `cedar.schema.json`）
 *   与 `apps/admin`（`<Can />`）三端共同消费。
 */
export const ACTIONS = {
  'dict:read': { label: '查询字典与字典项', group: '字典管理', mutating: false },
  'dict:write': { label: '新增、编辑与删除字典', group: '字典管理', mutating: true },
  'param:read': { label: '查询系统参数', group: '系统参数', mutating: false },
  'param:write': { label: '新增、编辑与删除系统参数', group: '系统参数', mutating: true },
  'resource:read': { label: '查询与预签名下载文件资源', group: '文件资源', mutating: false },
  'resource:write': { label: '预签名上传、确认与删除文件资源', group: '文件资源', mutating: true },
  'department:read': { label: '查询组织部门树', group: '组织架构', mutating: false },
  'department:write': { label: '维护组织部门树', group: '组织架构', mutating: true },
  'role:read': { label: '查询角色与权限配置', group: '角色权限', mutating: false },
  'role:write': { label: '新增、编辑与删除角色', group: '角色权限', mutating: true },
  'user:read': { label: '查询用户列表与详情', group: '用户管理', mutating: false },
  'user:write': { label: '新增、编辑、启停用户与分配角色', group: '用户管理', mutating: true },
  'session:read': { label: '查看在线登录会话', group: '安全治理', mutating: false },
  'session:revoke': { label: '强制踢出在线会话', group: '安全治理', mutating: true },
  'audit:read': { label: '查询审计日志与前后快照', group: '安全治理', mutating: false },
  'ai:use': { label: '使用 AI 快捷助手查询与问答', group: 'AI 助手', mutating: false },
  'ai:mutate': { label: '允许通过 AI 助手发起受控数据变更', group: 'AI 助手', mutating: true },
  'ai:audit:read': {
    label: '查看全员或部门范围内的 AI 交互审计记录',
    group: '安全治理',
    mutating: false,
  },
  'watermark:read': { label: '查询与反查水印溯源记录', group: '安全治理', mutating: false },
  'export:read': { label: '查询异步导出任务', group: '数据导出', mutating: false },
  'export:create': { label: '发起异步数据导出任务', group: '数据导出', mutating: true },
  'import:read': { label: '查询异步导入任务与错误报告', group: '数据导入', mutating: false },
  'import:create': { label: '下载导入模板并发起异步批量导入', group: '数据导入', mutating: true },
  'notice:read': { label: '查询系统公告与已读统计', group: '通知公告', mutating: false },
  'notice:write': {
    label: '创建、编辑、发布、撤回与删除系统公告',
    group: '通知公告',
    mutating: true,
  },
  'ops:read': {
    label: '查看运行态监控、Redis 缓存概况与 Webhook 回调记录',
    group: '系统运维',
    mutating: false,
  },
  'ops:write': {
    label: '执行缓存失效清理、Webhook 重放与兜底巡检',
    group: '系统运维',
    mutating: true,
  },
} as const satisfies Record<string, ActionMetadata>

/** 全仓强类型权限动作联合（严禁在契约、`authorize()` 或 `<Can />` 中回退为裸 `string`） */
export type Permission = keyof typeof ACTIONS

export const ALL_PERMISSIONS = Object.keys(ACTIONS) as readonly Permission[]

/** 校验权限值，并为 Scalar 提供可复用的枚举定义与逐项说明。 */
export const PermissionSchema = z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]]).meta({
  id: 'Permission',
  'x-enum-descriptions': Object.fromEntries(
    ALL_PERMISSIONS.map((permission) => [permission, ACTIONS[permission].label]),
  ),
})

export function isPermission(value: string): value is Permission {
  return Object.hasOwn(ACTIONS, value)
}
