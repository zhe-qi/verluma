# 安全与迁移不变量

## HTTP 与认证边界

- `trustProxy`：仅允许显式 CIDR / IP、`loopback` / `linklocal` / `uniquelocal` 或 `false`；严禁 `true`、通配符或数字跳数。
- oRPC 原始流作用域：必须挂载 `RequestLimitHandlerPlugin`（设置 `maxBodySize`）。
- 浏览器 Cookie 作用域（`/api/rpc/admin/*`、`/api/rpc/client/*`）：非 `GET` 校验 `Origin` / `Sec-Fetch-Site`；`GET` 挂载 `GetMethodCsrfProtectionHandlerPlugin`。
- OpenAPI REST（`/api/v1/client/*`）：使用 Better Auth `bearer`，调用 `getSession` 前必须剥离 `Cookie` 头。
- Passkey：RP ID 取 `ADMIN_ORIGIN` 主机名（生产 HTTPS）；管理台增删凭证需 5 分钟内重登；变更主机名须重新注册。
- DBSC：`AUTH_DBSC_ENABLED=true` 时须 `BETTER_AUTH_URL` 与 `ADMIN_ORIGIN` 同源且 HTTPS；反代透传 `Secure-Session-*`、`Sec-Secure-Session-Id`、`Set-Cookie`；已绑定会话须同时持有主 Cookie 与 5 分钟短效 Cookie，撤销会话同步清绑定；管理台 Cookie、Bearer 与 SSE 共用绑定状态。

## 数据库与迁移边界

- 双账号：`DATABASE_MIGRATE_URL` 为表 Owner；`DATABASE_URL` 为 `NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限。
- 认证全局表（`user` / `session` / `account` / `verification` / `passkey` / `two_factor`）永不开租户 RLS。
- 演进策略：Expand → Contract（不回滚库）；禁止 `server.ts` 启动时自动迁移，发布前独立执行 `node dist/migrate.js`（单连接 `pg_advisory_lock` + `lock_timeout=5s` + `statement_timeout=30s`）。
- DDL 门禁：`squawk-cli` + `.squawk.toml`；豁免用 `-- squawk-ignore <rule> <原因>`。`CREATE INDEX CONCURRENTLY` 不可放 Drizzle 事务迁移内，需窗口期事务外单独执行。
- 生产迁移前强制快照 + PITR，快照失败中止发布。

## 供应链与提交门禁

- `pnpm-workspace.yaml` 启用 `catalog:`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`、`allowBuilds` 白名单。
- `package.json` 通过 `packageManager` 与 `devEngines.packageManager` 锁定 pnpm 版本（禁 `npx only-allow`）。
- 提交前跑 `oxlint`、`oxfmt`、`tsc --noEmit` 与本地 `gitleaks`；CI 跑密钥历史扫描与 `pnpm check:ci`。
