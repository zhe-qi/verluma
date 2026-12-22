---
name: admin-crud-page
description: 在 Verluma 管理台新增 CRUD 页面、列表、详情抽屉或表单时使用，覆盖路由、权限、页面骨架、oRPC 和双语文案。
---

# 管理台 CRUD 页面

## 先读

1. [管理台规范](../../../apps/admin/AGENTS.md)。
2. [CRUD 样板页](../../../apps/admin/src/features/_example/index.tsx)与[用户管理页](../../../apps/admin/src/features/system/users/index.tsx)，后者包含路由预取、响应式工具栏和跨页多选。

## 工作流

1. 先完成契约，在非生产 API 的 `/doc` 选择「管理端（admin）」核对接口。业务查询与变更使用 [oRPC 客户端](../../../apps/admin/src/lib/orpc.ts)。
2. 新增独立页面时，参考[用户管理路由](../../../apps/admin/src/routes/_authenticated/system/users.tsx)接入文件路由与 `requireRoutePermission`。按需在 [`route-prefetch.ts`](../../../apps/admin/src/lib/route-prefetch.ts)预取首屏，复用页面实际使用的查询参数和缓存键。
   - 参照[样板路由加载器](../../../apps/admin/src/features/_example/route-loaders.ts)导出 routeLoaders，由 [`route-chunks.ts`](../../../apps/admin/src/lib/route-chunks.ts)自动聚合，供标签页和入口预加载使用。需要侧栏入口时同步 [`sidebar-data.ts`](../../../apps/admin/src/components/layout/data/sidebar-data.ts)的标题与权限，并核对面包屑和标签页标题。
   - 为新增列表在 [`route-shell-manifest.ts`](../../../apps/admin/src/components/shells/route-shell-manifest.ts)登记独立的路由加载骨架。按真实页面对齐工具栏、分页、列及表格高度，同时保留页面自身的请求加载、空态与错误态。
3. 列表页
   - 复用 `ListPageShell` 和 `getListQueryState`，使用契约的分页参数。偏移分页用 `toPaginationState(...)` 映射服务端元数据，游标分页按契约传递游标。
   - 用 [`useListTable`](../../../apps/admin/src/hooks/use-list-table.ts)创建表格，将返回的 `display` 传给 `ListPageShell.tableDisplay`。在 [`table-display.ts`](../../../apps/admin/src/lib/table-display.ts)登记稳定的视图键与主列，路由骨架的 `tableView` 使用同一个键。
   - 搜索复用 `TableSearchInput`，关键词改动需要重置分页时接 `useKeywordPagination`。带搜索和次要操作的响应式工具栏使用 `responsiveToolbar`。跨页勾选复用 `updateSelectedIds`，批量操作使用 `selectionActions`。
   - 时间用 `date-fns` v4 + `@date-fns/tz` 与 `formatDateTime`；ID/金额/时间统一 `tabular-nums`。
   - 状态/枚举展示映射必须标注 `Record<EnumType, ...>`，确保编译期完备。
   - 权限按钮/菜单一律包 `<Can permission="...">`，权限来自 `@verluma/contract/permissions`。
4. 表单
   - 表单 Zod Schema 必须优先从 `@verluma/contract` 的 `Create*InputSchema.pick()/omit()/extend()` 派生，仅覆写受控 UI 确有差异的字段（如空串 `""`、`__none__`/`__root__` 哨兵值）；严禁另起炉灶重抄整份 `z.object` 或手写 `z.enum(['active','disabled'])` / `z.array(z.string())`。参考 `_example/index.tsx` 与 `users/index.tsx`。
   - TanStack Form + Zod v4 Standard Schema，直接复用 `@verluma/contract` 的原子 Schema（`CodeKeySchema`、枚举 Schema）。
   - 用户/错误/权限视图模型优先从 `AuthMeOutput`、`ErrorData`、`Permission` 派生，不重复声明同构 `interface`。
   - PATCH 表单优先只提交用户实际改动的字段（或使用契约 `pickProvidedPatch` 语义），遵守 `undefined`（不动）与 `null`（清空）语义；当前已有系统页表单多为完整提交已校验字段，新增页保持清晰一致即可。
   - 提交失败统一 `applyServerError(err, form)`；Toast 带 `traceId`，方便 `pnpm logs --trace <id>`。
5. 详情使用 `DetailDrawerShell`。删除确认后按契约返回值更新相关列表和详情缓存。
6. 样式用主题语义变量。静态文案用 Paraglide `m.*`，同步 `messages/zh-CN.json` 和 `messages/en.json` 的键与插值参数。
7. 页面明确需要供 AI 助手导航或读取筛选、选中项时，按 [`extend-ai-capability`](../extend-ai-capability/SKILL.md) 接入。

<!-- module:ai -->

## 标准列表与新增表单的助手接入

仅在模块已声明对应能力时启用。列表从 `useRouteKeywordPagination()` 取得 `filters` 和 `changeFilters`，向 `ListPageShell` 传 `aiSearch={{ pathname, filters, changeFilters }}`。它只同步注册表允许的 keyword、status。额外观察字段和跨页选择继续显式适配。

新增表单从 `@/components/editor-dialog` 导入 `useAiEditor`。在页面调用 `const ai = useAiEditor(pathname, CreateOrderInputSchema, setOpen)`，向原 `EditorDialog` 传 `ai={ai}`，保留人工打开和关闭逻辑。只在原有提交回调中传回实际请求值和成功响应。

```ts
const values = CreateOrderInputSchema.parse(value)
ai.saved(values, await orpcClient.orders.create(values))
```

提交失败要抛给原表单处理。预填和恢复不得调用保存。模型输入、响应里的业务字段都不能代替人工提交值。特殊编辑与查重流程沿用专用 Hook。

<!-- endmodule -->

## 验收

```bash
pnpm --filter @verluma/admin typecheck
pnpm --filter @verluma/admin build
pnpm --filter @verluma/admin test:e2e   # 触及登录/关键路径时
pnpm check
```

- 不要引入 Effect / Axios / Radix UI；不要手写 fetch（S3 预签名直传除外）。
- 不要因为 React Compiler 而机械加 `useMemo` / `useCallback`。
- 验收入口权限、首屏请求、搜索与分页联动。涉及列表布局时，核对宽窄窗口下加载态与真实页面的对齐，以及相关控件的键盘操作。涉及显示设置或多选时，参考 [表格显示](../../../apps/admin/e2e/table-display.spec.ts)与[表格操作](../../../apps/admin/e2e/table-actions.spec.ts)的用例。
