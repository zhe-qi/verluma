# 安全与迁移不变量

## HTTP 与认证边界

- `trustProxy`：仅允许显式 CIDR / IP、`loopback` / `linklocal` / `uniquelocal` 或 `false`；严禁 `true`、通配符或数字跳数。
- oRPC 原始流作用域：必须挂载 `RequestLimitHandlerPlugin`（设置 `maxBodySize`）。
- 浏览器 Cookie 作用域（`/api/rpc/admin/*`、`/api/rpc/client/*`）：非 `GET` 校验 `Origin` / `Sec-Fetch-Site`；`GET` 挂载 `GetMethodCsrfProtectionHandlerPlugin`。
- OpenAPI REST（`/api/v1/client/*`）：使用 Better Auth `bearer`，调用 `getSession` 前必须剥离 `Cookie` 头。
- Passkey：RP ID 取 `ADMIN_ORIGIN` 主机名（生产 HTTPS）；管理台增删凭证需 5 分钟内重登；变更主机名须重新注册。
- DBSC：`AUTH_DBSC_ENABLED=true` 时须 `BETTER_AUTH_URL` 与 `ADMIN_ORIGIN` 同源且 HTTPS；反代透传 `Secure-Session-*`、`Sec-Secure-Session-Id`、`Set-Cookie`；已绑定会话须同时持有主 Cookie 与 5 分钟短效 Cookie，撤销会话同步清绑定；管理台 Cookie、Bearer 与 SSE 共用绑定状态。
- 会话签发与凭据对称：所有会话签发入口（密码 / Passkey / 2FA）须统一执行活跃态核验与防并发锁，禁用/删除账号不得返回 500 或跳过锁定计数；`mustChangePassword` 须拦截所有认证后凭据管理（含 `two-factor/*` 与 `passkey/*`）；重置密码或停用用户须同步清理会话与待验证凭证。
- 安全前置查询 Fail-Closed：登录锁定、主体加载等安全前置查库必须区分「查无此人」与「存储不可用（503）」，严禁 `catch(() => null)` 降级放行；运行时鉴权只读活跃角色，而防越级、目标管理与审计前快照须包含未软删的停用角色。
- 历史投影二次门控：AI 审计与历史回放对读工具与写提案适用同一套“当前业务权限 + 当前数据范围 + 最新脱敏字段”二次过滤；S3 预签名客户端须显式设置 `requestChecksumCalculation` 避免空文件 CRC32 拒收上传。

## 登录两步验证与危险操作复验

登录默认由用户在个人设置中开启两步验证。可在 API 环境变量中配置强制范围，所有实例使用相同的配置和认证密钥，重启后生效。

| 环境变量          | 默认值     | 作用                                                                                      |
| ----------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `AUTH_2FA_POLICY` | `optional` | 可选 `super-admin` 强制超级管理员绑定验证器，或 `all` 强制全员绑定                        |
| `AUTH_2FA_ROLES`  | 空         | 额外强制的角色编码，按大小写精确匹配，逗号分隔，如 `dept_manager,auditor`。只匹配生效角色 |

强制范围取并集。开启任一强制策略后，密码登录统一忽略记住设备，已绑定用户按原流程输入动态码或备用码。通行密钥登录保留本机用户验证。未绑定的受限账号只能在管理台完成必要的改密和绑定，或退出。服务端允许读取本人资料，阻止普通业务、AI 对话和 SSE，并拒绝受限账号关闭两步验证。上线前确认角色编码与现有数据匹配，并妥善保管备用码。

危险操作复验独立生效。默认保护用户创建、分配角色、单个和批量删除用户、重置密码，以及角色创建、编辑、删除、添加和移出成员。新增保护时在管理端契约中声明，例如 `adminProcedure('role:write', { stepUp: 'required' })`。系统先校验权限，再复验身份，业务内的范围和状态检查继续生效。

| stepUp     | 复验方式                                                             | 凭证范围                                                                              |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `required` | 已开启两步验证时使用动态码或通行密钥，未开启时使用当前密码或通行密钥 | 当前账号、会话及同一接口内可复用 5 分钟                                               |
| `always`   | 同上                                                                 | 绑定本次请求内容，60 秒内仅一次。删除用户、批量删除用户、删除角色和重置密码使用此模式 |
| `mfa`      | 仅动态码或通行密钥，不能用密码。使用前确保账号已绑定可用凭据         | 同 `always`                                                                           |

管理台收到 `403 STEP_UP_REQUIRED` 自动弹窗。自建客户端从错误的 `data.stepUp` 读取挑战，3 分钟内调用 `auth.verifyStepUp`，将返回的 `proof` 放入 `X-Verluma-Step-Up` 请求头，按原始输入重发一次。反向代理应透传该请求头，禁止记录凭证、验证请求体和响应体。取消或网络异常时不得自动重放写请求。单次凭证在执行业务前核销，业务失败也要重新验证。

每账号每自然分钟最多尝试 10 次。同一动态码在有效窗口中只能用于一次操作复验。审计动作 `auth:verify-step-up` 记录目标接口、方式和结果，业务变更另有独立审计。挑战、凭证和限流计数存放在 Redis，存储故障时拒绝执行受保护操作。

## 数据库与迁移边界

- 双账号：`DATABASE_MIGRATE_URL` 为表 Owner；`DATABASE_URL` 为 `NOSUPERUSER`、`NOBYPASSRLS`、无 DDL 权限。
- 认证全局表（`user` / `session` / `account` / `verification` / `passkey` / `two_factor`）永不开租户 RLS。
- 演进策略：Expand → Contract（不回滚库）；禁止 `server.ts` 启动时自动迁移，发布前独立执行 `node dist/migrate.js`（单连接 `pg_advisory_lock` + `lock_timeout=5s` + `statement_timeout=30s`）。
- DDL 门禁：`squawk-cli` + `.squawk.toml`；豁免时在 SQL 前单独写一行中文原因，下一行仅写 `-- squawk-ignore <rule>`。`CREATE INDEX CONCURRENTLY` 不可放 Drizzle 事务迁移内，需窗口期事务外单独执行。
- 生产迁移前强制快照 + PITR，快照失败中止发布。

### 租户 RLS 与行级数据范围

启用租户 RLS 的业务表按交集判定可见性，必须同时满足「记录属于当前租户」与「行级数据范围放行」。

- 租户边界由 PostgreSQL RLS 强制执行。以非特权应用角色在 `withCurrentTenant`（底层 `DbService.withTenant`）事务中读写，缺少租户上下文时读取零行、写入被拒绝。
- 列表与聚合在同一租户事务内使用 `resolveDataScope` 与 `toScopeSql` 追加范围条件，并与业务过滤按 AND 组合。单行操作在租户事务内读取后显式检查行可见性，写入涉及多步时在同一事务内完成。
- 安装部门模块时，部门范围按角色放行匹配部门或本人归属。无部门模块时，超管或显式 `ALL` 角色可见当前租户内所有行，其余范围收窄为本人；裁剪部门后，即使查询提供部门列，历史部门计划也只能按本人归属过滤。旧主体缓存只要仍带部门身份或部门范围，便重新从数据库加载；这项检查同样适用于标记为 `ALL` 或 `SELF_ONLY` 的缓存。
- `ALL` 只省略应用层范围条件，租户 RLS 仍约束所有查询，包括超管查询。部门分支与本人分支之间的 OR 仍受租户边界约束。

[`tenant-scope.test.ts`](../apps/api/src/shared/tenant-scope.test.ts) 用正式迁移中的 RLS 策略和非特权 PGlite 角色，验证有部门和无部门组合都满足上述交集。

## 工作流投递

导入、导出、Webhook 收单与手工重放在业务事务内写入 `outbox_events`。提交或定时补投时，投递器先在 PostgreSQL 领取意图，再在事务外调用 Hatchet。Worker 每分钟执行 `system.outbox.dispatch`，每批最多 32 行、4 路并发。失败指数退避至最多一小时，领取进程退出后两分钟可接管。已确认的意图保留七天并分批清理。

`subject_id` 关联业务对象。同一工作流的非空 `dedupe_key` 仅在待投递期间唯一，传 `NULL` 时每条意图独立入队。导入、导出与 Webhook 使用各自的任务或事件 ID 作去重键。

同一意图每次投递携带相同的 `outboxEventId`。导入和导出按业务任务主键原子领取，Webhook 处理器按稳定的入库事件 ID 对自己的写入做持久去重。`pnpm logs` 可查看 `outboxPending`、`outboxOldestAgeMs` 和 `outboxLastFailure`。无引擎开发模式保存意图，启用相应工作流后补投。

## 审计与登录日志边界

- 本地 PostgreSQL 是审计与登录日志的权威数据源，负责事务写入和热数据查询。两类日志分别按保留天数分批清理。
- 实时外发通过 `db.onAfterCommit` 在提交后投递统一的 5W `SecurityLogEvent`。通过 `LOG_DRAIN_MODE=disabled|stdout|http` 配置 `LogDrainService`，也可通过 `CoreAppLayerOptions.logDrainAdapters` 接入外部系统。适配器故障单独记录，已提交的业务请求继续成功。
- 设置 `LOG_ARCHIVE_ENABLED=true` 后，`LogArchiveService` 复用 `StorageService` 写入 `.jsonl.gz`，也可通过 `CoreAppLayerOptions.logArchiveAdapter` 接入外部归档。每批在事务外归档成功后才按该批 ID 删除。归档失败时保留当前批次并中止清理，重试可能重复归档同一事件，可按 `eventId` 去重。关闭归档时直接分批删除过期行。
- 运维宽事件记录请求和任务的运行状态。管理操作与登录行为由独立的安全日志记录。
- OTLP 导出前移除异常原文和状态描述，仅保留允许的异常类型与有限源码位置。带异常字段或 WARN 及以上的日志隐藏正文和自定义属性，保留级别与追踪关联。排查时按 trace ID 关联操作和失败状态。普通业务属性、低级别纯文本以及 SDK 自行写入的标准错误仍需在调用点控制内容。

## 供应链与提交门禁

- `pnpm-workspace.yaml` 启用 `catalog:`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`、`allowBuilds` 白名单。
- `package.json` 通过 `packageManager` 与 `devEngines.packageManager` 锁定 pnpm 版本（禁 `npx only-allow`）。
- 提交前跑 `oxlint`、`oxfmt`、`tsc --noEmit` 与本地 `gitleaks`；CI 跑密钥历史扫描与 `pnpm check:ci`。
