---
name: admin-crud-page
description: 在 Verluma 管理台（apps/admin）新增 CRUD 页面、列表/详情抽屉或表单时使用。复用 Base UI 外壳（ListPageShell / DetailDrawerShell / DashboardShell）、oRPC TanStack Query、<Can /> 与统一错误映射。
---

# 管理台 CRUD 页面

## 先读

1. `apps/admin/AGENTS.md`。
2. `apps/admin/src/features/_example/index.tsx`。
3. `apps/admin/src/features/system/audit-logs/index.tsx`（真实复杂页面）。
4. `apps/admin/src/lib/orpc.ts`、`applyServerError`（位于 `apps/admin/src/lib/error-handler.ts`）、`<Can />` 与 `ListPageShell` / `DetailDrawerShell`。

## 工作流

1. 先完成契约，在非生产 API 的 `/doc` 选择「管理端（admin）」核对接口。页面只消费 `@orpc/tanstack-query` 生成的客户端。
2. 列表页：
   - 用 `ListPageShell` + TanStack Table；分页参数直接来自契约 `createOffset*` / `createCursor*`；分页状态统一走 `ListPageShell` 的 `toPaginationState(...)` 辅助（基于 `OffsetPaginationMeta` 派生），禁止在页面手写重复的分页对象字面量。
   - 时间用 `date-fns` v4 + `@date-fns/tz` 与 `formatDateTime`；ID/金额/时间统一 `tabular-nums`。
   - 状态/枚举展示映射必须标注 `Record<EnumType, ...>`，确保编译期完备。
   - 权限按钮/菜单一律包 `<Can permission="...">`，权限来自 `@verluma/contract/permissions`。
3. 表单：
   - 表单 Zod Schema 必须优先从 `@verluma/contract` 的 `Create*InputSchema.pick()/omit()/extend()` 派生，仅覆写受控 UI 确有差异的字段（如空串 `""`、`__none__`/`__root__` 哨兵值）；严禁另起炉灶重抄整份 `z.object` 或手写 `z.enum(['active','disabled'])` / `z.array(z.string())`。参考 `_example/index.tsx` 与 `users/index.tsx`。
   - TanStack Form + Zod v4 Standard Schema，直接复用 `@verluma/contract` 的原子 Schema（`CodeKeySchema`、枚举 Schema）。
   - 用户/错误/权限视图模型优先从 `AuthMeOutput`、`ErrorData`、`Permission` 派生，不重复声明同构 `interface`。
   - PATCH 表单优先只提交用户实际改动的字段（或使用契约 `pickProvidedPatch` 语义），遵守 `undefined`（不动）与 `null`（清空）语义；当前已有系统页表单多为完整提交已校验字段，新增页保持清晰一致即可。
   - 提交失败统一 `applyServerError(err, form)`；Toast 带 `traceId`，方便 `pnpm logs -- --trace <id>`。
4. 详情/删除：用 `DetailDrawerShell`；删除确认后按契约 `{ id, deleted: true }` 更新缓存。
5. 样式：禁止硬编码 `#hex`，使用 `apps/admin/src/styles/theme.css` 的 OKLCH 变量；界面文案全部简体中文。

## 验收

```bash
pnpm --filter @verluma/admin typecheck
pnpm --filter @verluma/admin build
pnpm --filter @verluma/admin test:e2e   # 触及登录/关键路径时
pnpm check
```

- 不要引入 Effect / Axios / Radix UI；不要手写 fetch（S3 预签名直传除外）。
- 不要因为 React Compiler 而机械加 `useMemo` / `useCallback`。
