---
name: enable-multi-tenant
description: 在 Verluma 把单租户系统改造为 PostgreSQL RLS 多租户，或新增多租户业务切片时使用：入口/认证配方选择、tenantColumns + withTenant + CurrentTenant 接线、Redis/SSE/S3/Hatchet 租户维度、隔离单测与上线自检。
---

# 启用 Verluma 多租户

## 先读

1. [核心工程约定](../../../AGENTS.md#核心工程约定)与[模块边界](../../../AGENTS.md#模块边界)。
2. [数据库与迁移边界](../../../docs/security.md#数据库与迁移边界)。
3. `libs/db/src/columns.ts` 与 `libs/db/src/schema/rls-opt-in.ts`（唯一允许的 RLS 写法样板）。
4. `apps/api/src/testing/pglite-harness.ts` 与 `libs/db/src/db.test.ts` 的 Opt-in RLS 回归用例。
5. `safe-db-migration` 与 `new-vertical-slice` 两个 Skill（迁移门禁与切片四文件定责）。

## 内置原语导入

- `@verluma/db/columns`：`TENANT_SETTING_KEY`、`tenantColumns`、`tenantRlsPolicy`、`tenantColumnComments`
- `#infra/db.layer`：`DbService.withTenant(tenantId, effect)`
- `#shared/tenant`：`TenantContext`、`CurrentTenant`、`withCurrentTenant`、`createTenantMiddleware`、`tenantScopedKey`、`tenantObjectKey`、`defineTenantEffectTask`
- `#shared/sse-hub`：`subscribe(..., { scope })`、`publishScope`、`disconnectScope`、`publishNotice(..., { scope })`
- `#infra/redis.layer`：`getAuthzVersion(scope?)`、`bumpAuthzVersion(scope?)`、`bumpUserAuthzVersion(userId, scope?)`、`getPrincipalCache(userId, scope?)`
- `#testing/tenant-isolation`：`assertTenantIsolation(...)`（跑在非特权 PGlite `app_user` 下）

## 开工前必须与用户确认的 2 个决策

**决策 1：入口/认证模型**

| 选项 | 含义 | 何时选 |
| :--- | :--- | :--- |
| 配方 A | Better Auth `organization()` 插件：一个自然人加入多个组织、会话 `activeOrganizationId` 切换 | 海外 / 现代 B2B Workspace（Notion/Linear/Vercel 风格） |
| 配方 B | 自建 `tenants`（`code`/`slug`/`status`/`plan`）+ `tenant_members`：子域名 / `X-Tenant-Code` / 登录页选企业 | 国内 B2B 交付，需要租户编码、冻结停机、运营开户 |
| 混合 | 底座不变，`resolveTenant` 双读；**只保留一套物理表** | 既要 Workspace 体验又要企业编码 |

**决策 2：改造范围**

- 仅新业务切片多租户（现有系统表保持单租户 + 部门数据范围）——推荐起步；
- 现有系统切片全量多租户化（需评估 `roles`/`departments`/`dicts`/`params`/`audit_logs` 等主干表的租户归属，工作量大且要做存量数据回填）。

**这两个决策未确认前不要写任何 Schema 或路由改造。** 涉及敏感字段时按核心工程约定与用户确认。

## 执行步骤

1. **底座先跑通一张表**：`libs/db/src/schema/<slice>.ts` 用 `pgTable.withRLS` + `...tenantColumns` + `tenantRlsPolicy('<表>_tenant_isolation')`，配 `uniqueIndex(...).on(t.tenantId, t.code)`、`index().on(t.tenantId)`、复合 `foreignKey`（`columns: [t.xxxId, t.tenantId]`）。同步补 `schema/<slice>.comments.ts`（`tenantColumnComments`）、`schema/index.ts` 导出、`comments.ts` 聚合。
2. **迁移门禁**。运行 `db:generate`，确认迁移 SQL 含 `ENABLE ROW LEVEL SECURITY` 与 `CREATE POLICY`。再按[迁移指南](../safe-db-migration/SKILL.md)生成注释迁移、核对快照并检查 DDL，在验证库执行迁移后运行 `db:comments:check`。
3. **认证与租户归属**：按决策 1 接线；产出统一适配器 `loadTenantMembership(userId, tenantId)`（放 `apps/api/src/shared/`，勿放 feature `repo.ts`）。
4. **入口解析**：用 `createTenantMiddleware(resolveTenant)` 生成中间件，校验「租户存在 + 未冻结 + 成员有效」，失败早返回 `appError('TENANT_ACCESS_DENIED', { tenantId })`。逐个核对 `admin` / `client` / `public` / `mcp` / `openapi` / `ai-tools` / `webhook` / `sse` 入口。
5. **service 取租户**：`yield* CurrentTenant`（读）与 `withCurrentTenant(effect)`（包事务读写）；主体仍用 `yield* CurrentActor`。
6. **横向设施带租户维度**：`tenantScopedKey(tenantId, ...)`、`bumpAuthzVersion(tenantId)` / `bumpUserAuthzVersion(userId, tenantId)` / `getPrincipalCache(userId, tenantId)`、`sse.subscribe(..., { scope })` / `publishScope` / `disconnectScope` / `publishNotice(..., { scope })`、`tenantObjectKey(tenantId, ...)`（同步扩展 `apps/api/src/infra/storage.layer.ts` 的 `SAFE_OBJECT_KEY_PATTERN` 允许 `tenants/` 前缀）、`defineTenantEffectTask` + `runNoWait(task, { tenantId })`。
7. **Cron**：调度器枚举活跃租户，`Effect.forEach(..., { concurrency: 5 })` 逐租户派发，禁止全库单次扫描。
8. **平台/租户双后台**：`ops` 路由不挂租户中间件但加 `requirePlatformAdmin`（`isSuperAdmin`）；租户管理员只拿本租户权限，`ops:*` 永不下发。
9. **前端切换顺序**（`apps/admin`）：切会话租户 → `queryClient.clear()` → SSE `useAdminSseStream` 依赖数组加入 `tenantId` 重连 → 清 `tabs-store` / `storage` 的页签与筛选草稿。
10. **单测**：每张多租户表配 `assertTenantIsolation(...)` 用例，跑在 PGlite 非特权 `app_user` 下。

同时使用租户 RLS 和行级数据范围时，两层按 AND 组合。列表与聚合保留 `toScopeSql`，单行读写显式检查行可见性，均在租户事务内执行。`ALL` 和超管只放开当前租户内的范围条件。无部门模块时，非超管且无显式 `ALL` 的角色只可访问本租户内本人归属行。语义和性质测试见 [安全不变量](../../../docs/security.md#租户-rls-与行级数据范围)。

## 不可违反红线

- **强制复用内置原语**：严禁手写 `set_config` / 裸 `CREATE POLICY` / 裸 `SET app.tenant_id`，一律 `tenantColumns` + `tenantRlsPolicy` + `DbService.withTenant`（`withCurrentTenant`）。
- **全局认证表永不开 RLS**：`user` / `session` / `account` / `verification` / `passkey` / `two_factor`，以及配方 A 的 `organization`/`member`/`invitation`、配方 B 的 `tenants`/`tenant_members`。它们的数据在租户注入之前就要读。
- **`SET LOCAL` 必须事务级**：只用 `withTenant`（内部 `true`）；禁用会话级 `set_config(..., false)`。
- **跨表引用带租户**：复合外键 `(xxx_id, tenant_id)` + 被引用端唯一索引，禁止单列外键。
- **每张多租户表必须有 `assertTenantIsolation` 单测**，否则视为未完成。
- **切租户前端必清 `queryClient` + 重连 SSE**；`queryClient.invalidateQueries` 不够。
- **多租户下禁止对租户业务调用 `publishAll`**；`publishAll` 仅限平台级运维通告。
- **Webhook 租户归属只认验签 payload**，禁止信任 `X-Tenant-Code` 等请求头。
- **租户事务不跨 Fiber**：跨租户批处理按租户串行或分组，禁止在 `Effect.all` 并发里共享同一事务。
- 配方 A 用随 `better-auth` 一起安装的 `organization` 插件即可。

## 验收

租户注入影响共享行为，按[验证约定](../../../AGENTS.md#验证)先预览选测范围。并行改动时显式传入本任务全部路径。核对 `CurrentTenant` 注入的类型检查和跨租户读写拒绝实测，以下命令只补尚未覆盖的项目。

```bash
pnpm test <新增/改动的租户隔离测试路径>
pnpm --filter @verluma/db db:check-migrations
pnpm --filter @verluma/db db:check-ddl
pnpm --filter @verluma/db db:comments:check
pnpm --filter @verluma/authz authz:validate      # 有权限点变更时
```

上线前 SQL 核验：

```sql
-- 1. 检查 RLS / FORCE RLS 与 owner（认证表不得开启；owner 与应用账号同名须 FORCE）
SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relrowsecurity DESC, c.relname;

-- 2. 有 tenant_id 却无策略的表（必须为空）
SELECT c.relname FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname);

-- 3. 应用账号必须 rolsuper = false 且 rolbypassrls = false
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```
