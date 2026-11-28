# ADR 0004：管理后台（`apps/admin`）前端权限体系与体验规范

- **状态**：已定稿（供 Step 10 `apps/admin` 落地遵循）
- **日期**：2026-11-25
- **关联**：[ADR 0002](./0002-security-and-migrations.md)（安全边界与数据权限）

## 背景

传统后台模板（RuoYi / Vben 后端路由模式）常把前端路由路径、图标、按钮编码存进数据库 `sys_menu` 表，导致前后端强耦合、重构路由需写 SQL、且界面与接口权限容易漂移。同时，只做「无权直接隐藏按钮」会让用户在遇到内置保护或行级范围限制时缺乏反馈。

借鉴 **React-Admin / Refine** 的声明式 `<CanAccess>` + `reason` 范式，结合 Verluma 已有契约真理源（`@verluma/contract/permissions`），在 Step 10 启动前锁定前端权限体系设计。

## 核心决策

### 1. 安全边界与单一真理源

- **前端只做 UX 裁切，安全 100% 在后端**：按钮隐藏、路由拦截均属于交互优化；所有请求由后端 `createAccessMetaInterceptor()` + AWS Cedar + `DataScopePlan` / `assertDataScopeAccess()` 兜底。
- **权限点强类型消费**：前端直接从 `@verluma/contract/permissions` 导入 `Permission` 联合与 `ACTIONS` 元数据，**严禁手写裸字符串权限点，严禁在业务组件散写 `roles.includes('admin')`**。
- **无 `sys_menu` 数据库菜单表**：路由与侧边栏导航在 `apps/admin` 静态声明，导航项与路由守卫共享同一份强类型 `permission?: Permission` 元数据。

### 2. `auth.me` 会话快照契约

- 前端启动时通过 `@orpc/tanstack-query` 查询 `auth.me` 作为全局权限快照（`user` / `department` / `dataScope` / `roles` / `permissions` / `isSuperAdmin`）。
- **Step 10 增补项**：若前端需要对 `DEPT_AND_CHILDREN` 列表做精确行级按钮预判，在 `auth.me` 响应中顺手透出 `visibleDepartmentIds: string[]`（后端 `actor` 切片已持有，零额外查库），前后端复用同一套 `canAccessRow` 纯函数语义。（**按需后续扩展**：当前 `apps/admin/src/components/can.tsx` 已落地 `permission` / `mode` / `guard` / `behavior` / `fallback`，`visibleDepartmentIds` 与 `canAccessRow` 尚未落地。）

### 3. 三层前端权限原语

#### A. Hook：`useCan(query)`

```ts
export interface CanQuery {
  /** 功能权限点（数组时由 mode 控制全满足或任一满足） */
  readonly permission?: Permission | readonly Permission[]
  readonly mode?: 'all' | 'any' // 默认 'any'
  /** 可选行级归属信息：用于在列表/详情页预判当前行是否允许操作（按需后续扩展；当前 `can.tsx` 未落地 `record`） */
  readonly record?: {
    readonly departmentId?: string | null
    readonly ownerId?: string | null
  }
  /** 可选业务不变量护栏：返回 true 放行，返回中文文案则视为不可用并作为 reason */
  readonly guard?: () => true | string
}

export interface CanResult {
  readonly allowed: boolean
  readonly reason?: string
}
```

判定顺序固定为：**未登录 → 功能权限点（超管直通） → 行级数据范围（超管 / `ALL` 直通） → 业务不变量 `guard`**，命中任意拒绝分支立即返回 `{ allowed: false, reason }`（简体中文解释）。

#### B. 声明式组件：`<Can />`

| 属性                                       | 说明                                                                                             | 默认值                 |
| :----------------------------------------- | :----------------------------------------------------------------------------------------------- | :--------------------- |
| `permission` / `mode` / `record` / `guard` | 与 `useCan()` 同构                                                                               | —                      |
| `behavior`                                 | `'hide'`（无权不渲染）或 `'disable'`（保留元素、注入 `disabled` 并包裹 `Tooltip` 显示 `reason`） | `'hide'`               |
| `reason`                                   | 覆盖默认拒绝文案（如 `"仅超级管理员可修改系统内置角色"`）                                        | 使用 `useCan().reason` |
| `fallback`                                 | `behavior="hide"` 时可选渲染的降级占位节点                                                       | `null`                 |

> **按需后续扩展**：上表 `record` 与 `reason` 覆盖 prop 尚未在 `apps/admin/src/components/can.tsx` 落地；当前 `can.tsx` 已落地 `permission` / `mode` / `guard` / `behavior` / `fallback`，编写组件请以此为准，勿照本 ADR 使用不存在的 props。

使用约定：

- **新建按钮、二级功能入口、批量工具栏** → 默认 `behavior="hide"`，保持界面清爽；
- **表格行关键操作、受内置/状态保护的按钮**（如删除内置角色、踢出当前登录会话、修改只读参数） → 使用 `behavior="disable"`，让用户悬停即知不可点原因，避免误以为是 Bug。

#### C. 静态路由守卫与菜单投影（TanStack Router）

- **单点声明**：菜单树与路由表共用声明式权限字段（`permission?: Permission`），侧边栏渲染时自动过滤无权叶子项并隐藏空分组。
- **直敲 URL 拦截**：在认证布局路由（`_authenticated`）或路由 `beforeLoad` 中校验 `permission`，无权时统一渲染站内 `403` 页（展示缺失权限所属模块中文名与「返回首页」按钮，严禁无限重定向）。

### 4. 服务端错误与权限快照联动

在 `applyServerError(err, form?)` 统一收口：

- `401 UNAUTHORIZED` / `SESSION_EXPIRED`：清空 TanStack Query 缓存并携带 `redirect` 参数跳转登录页；
- `403 FORBIDDEN` / `DATA_SCOPE_DENIED`：弹出中文错误提示（附一键复制 `traceId`），并**静默失效 `auth.me` 缓存**以拉取最新权限（处理管理员刚回收当前用户权限的场景）。

## 明确不做

- **不在前端打包 Cedar WASM**：前端只做基于 `auth.me` 权限集合与 `canAccessRow` 的轻量同步判定，既省包体积又避免暴露后端策略文件。
- **不建数据库 `sys_menu` 动态路由表**：避免前后端路由漂移与维护双份结构。
- **不以角色码做业务判断**：除展示角色徽章外，逻辑层禁止判断 `role === 'xxx'`。
