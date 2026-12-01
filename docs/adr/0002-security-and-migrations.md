# ADR 0002：安全边界、数据权限 / Opt-in RLS、供应链与迁移护栏

- **状态**：已采纳（2026-11-25 校准）
- **日期**：2026-11-25

## 核心决策

1. **HTTP 与双端认证防穿透边界**：
   - `trustProxy` 仅允许显式可信反代 CIDR / IP、`loopback`/`linklocal`/`uniquelocal` 或 `false`，严禁设为 `true`、通配符或纯数字跳数（遵循 Fastify 5.12.8 fail-closed 防伪造安全基线）。
   - oRPC 原始流透传作用域必须显式挂载 `RequestLimitHandlerPlugin`（设置 `maxBodySize`）补回 Fastify `bodyLimit`。
   - 浏览器 Cookie 作用域（`/api/rpc/admin/*`、`/api/rpc/client/*`）对非 `GET` 强校验 `Origin` / `Sec-Fetch-Site`，对 `GET` 挂 `GetMethodCsrfProtectionHandlerPlugin`。
   - 非浏览器 OpenAPI REST（`/api/v1/client/*`）走 Better Auth `bearer` 认证，并在调用 `getSession` 前显式剥离 `Cookie` 头，防止浏览器自动携带 Cookie 触发 CSRF 穿透。
   - 管理台通行密钥使用 `ADMIN_ORIGIN` 的主机名作为 RP ID，生产使用 HTTPS。管理员重新登录后五分钟内可在「设置 → 安全」添加或移除凭证。用户名密码和已启用的 TOTP 可用于换设备或丢失凭证时重新登录。更改管理台主机名后，需要在新地址重新注册通行密钥。
   - 试点 DBSC 时设 `AUTH_DBSC_ENABLED=true`，令 `BETTER_AUTH_URL` 与 `ADMIN_ORIGIN` 同源且使用 HTTPS。管理台通过同源 `/api` 反代，反代应保留 `Secure-Session-*`、`Sec-Secure-Session-Id` 和 `Set-Cookie`。支持的浏览器在登录后注册设备公钥，续签五分钟有效的短效 Cookie。未注册的浏览器继续使用普通会话。已绑定会话须同时持有主 Cookie 和短效 Cookie，撤销会话同时清除设备绑定。关闭开关后停止新绑定，已绑定会话可续签至撤销或到期。
   - 发布时先执行数据库迁移并同步注释，再启用新版本。开启 DBSC 后，用目标环境的 Chrome 检查设备会话注册、短效凭证过期后的续签和注销后的撤销。确认管理台 Cookie 会话、纯 Bearer 请求与 SSE 都遵循同一绑定状态。
2. **PostgreSQL 双账号隔离、单租户数据权限默认与 Opt-in 多租户 RLS**：
   - 迁移使用 `DATABASE_MIGRATE_URL`（Owner）；应用运行使用 `DATABASE_URL`（`verluma_app`：`NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限）。
   - **默认单租户 + 部门数据权限**：主干核心表（`dicts`、`params`、`resources`、`departments`、`roles`、`audit_logs`、`export_jobs`）不强塞无意义的 `tenant_id`。行级数据范围统一走 `applyDataScope()`（`ALL` / `DEPT_AND_CHILDREN` / `DEPT_ONLY` / `SELF_ONLY`）配合 Cedar 动作与 ABAC 终审。
   - **按需 Opt-in 多租户 RLS**：`DbService` 保留 `SET LOCAL` 会话变量注入能力与非特权 PGlite `app_user`（`SET LOCAL ROLE app_user`）测试基建，并配 1 条独立 RLS 回归单测（`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid`），需要做 SaaS 多租户时零重构即可开启。Better Auth 全局认证表（`user` / `session` / `account` / `verification`）永不开租户 RLS。
3. **数据库开发与生产迁移**：
   - 个人可重建库允许用 `db:push` 迭代。定稿后运行 `db:generate`，在另一份处于上一版的数据库上验证升级。共享环境只执行已提交的迁移。
   - CI / Hook 静态 SQL 门禁以 `squawk-cli` 原生规则为主（拦截 `DROP TABLE`、`DROP COLUMN`、`ALTER COLUMN ... TYPE`、非并发索引等），豁免走官方行内注释 `-- squawk-ignore <rule>`；`libs/db/src/ddl-gate.ts` 仅保留 Squawk 尚未覆盖的项目特有规则（普通 `TRUNCATE` 与 `CONCURRENTLY` 必须声明 `-- migrate:no-transaction`）。
   - 遵循 Expand → Contract 零停机演进策略（代码可随时回滚，库不回滚）。
   - 发布前独立前置执行 `node dist/migrate.js`（严禁在 `server.ts` 启动时自动迁移），使用自定义按文件 Runner、会话级 `pg_advisory_lock`、事务内 `SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'`，并发索引独立成单文件并声明 `-- migrate:no-transaction` 与 `-- migrate:statement-timeout=0`。
   - 生产强制 PITR + 迁移前自动快照（快照失败 Fail-Closed 中止发布）。
4. **供应链安全与密钥扫描**：
   - `pnpm-workspace.yaml` 统一启用 `catalog:`、`trustPolicy: no-downgrade`、`minimumReleaseAge: 1440`、`blockExoticSubdeps: true` 与显式 `allowBuilds` 白名单。
   - `package.json` 用 `packageManager` + `devEngines.packageManager` 零远程下载锁死 pnpm 11（禁用 `npx only-allow`）。
   - 提交前执行 `oxlint`、`oxfmt`、`tsc --noEmit`，本机已安装 Gitleaks 时扫描暂存区。GitHub Actions 在推送和 PR 时扫描 Git 历史，手动运行或推送版本标签时执行完整门禁 `pnpm check:ci`；依赖漏洞可用 `osv-scanner` 手动检查。
