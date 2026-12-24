# Verluma 外部 AI 接入改造计划

2026-12-24 阶段 0 已通过[隔离验收](audits/session-migration.md)，阶段 1 与阶段 2 的个人客户端进展见[外部授权实测](audits/external-oauth.md)。阶段 3 与阶段 4 的查询、目录翻页、公告草稿和受控提案见[工具与提案验收](audits/external-tools.md)。生产容量留到上线前复测。本文合并 2026-12-23 的会话研究与架构审查，作为唯一执行基线。正文列出拟实施的改动和验收条件，附录保留历史证据。现有能力以[外部助手说明](../apps/docs/content/docs/ai-assistant.mdx)和[安全不变量](security.md)为准。

## 目标与第一步

员工从不同 AI 客户端访问企业后台时，沿用本人在 Verluma 的账号、岗位、部门、权限和数据范围。业务开发者声明一次查询，即可按需提供给内置助手和外部 MCP。第三方负责模型、任务分配和协作，Verluma 负责本系统内的授权、执行和审计。

**第一项交付**是完成 PostgreSQL 会话迁移并验证登录、续期和撤销。**首个外部业务验收**是让只有公告读权限、没有字典权限的员工，通过管理端 MCP 查询公告状态。授权范围配置完成后，公告切片只需在[已有查询](../apps/api/src/features/notices/agent.ts)上显式开放，无需编写 MCP 注册代码。用户只能看到允许的公告及其 ID、状态和更新时间，不能看到字典工具。

| 阶段                    | 优先级 | 完成标志                                                   |
| ----------------------- | ------ | ---------------------------------------------------------- |
| 0. 迁回 PostgreSQL 会话 | P0     | 两种共享状态后端均使用同一张登录会话表，完成回归与压测     |
| 1. 解除字典绑定         | P0     | 公告和字典按各自权限独立开放，只读接入不申请写权限         |
| 2. 多客户端委托         | P0     | 同一员工可授权两个客户端，单独撤销一个不影响另一个         |
| 3. 共享查询和技能       | P1     | 新业务模块无需手写 MCP 适配即可提供标准查询和业务说明      |
| 4. 草稿与受控提案       | P1     | 第二个业务领域完成从外部提议到员工确认、执行和审计的全过程 |

先单独验收阶段 0，再接入 Better Auth MCP。阶段 1 通过后可分别推进客户端联调和查询扩展。阶段 4 依赖委托复核与业务能力注册稳定。每阶段记录变更、验证命令、通过与未通过项、真实联调环境和回退结果。

## 架构边界

- 保留公开只读的 `/api/mcp` 和受委托的 `/api/admin/mcp` 两个入口。管理台继续使用现有业务接口。共享业务 Service、契约与权限，不把全部 CRUD 自动发布为工具。
- 第三方配置连接并发起授权，身份提供方负责客户端注册、用户同意和撤销。Verluma 校验调用方和员工身份。员工可用的工具取显式发布、有效委托、当前业务权限的交集。执行时继续检查数据范围、对象可见性和业务状态。
- 复用现有审计，记录经验证的客户端、员工、工具、调用编号、资源和结果。第三方任务编号仅用于关联。若 Paperclip 以自己的客户端身份调用，只据此记录 Paperclip，不推断背后的模型。
- 不建设 AI 员工组织、第二套角色权限、应用管理中心、跨平台追踪或任务调度系统。无人值守的机器身份另案评估。
- 暂不新增飞书、Paperclip 或 Codex 专用模块，不扩展 A2A 编排。确有事件推送需求再接入，允许丢失的通知可在事务提交后发送，可靠投递复用现有 Outbox 和 Worker，由接收方按事件编号去重。

### 登录会话与外部访问令牌

| 入口                      | 接受的凭证                              | 服务端处理                                                                                             |
| ------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 管理台与内置 AI           | Better Auth 会话 Cookie                 | 从 PostgreSQL 读取员工会话，按现有策略检查设备绑定和敏感操作身份复验。管理台不签发会话 JWT。           |
| 现有用户 REST 接口        | Bearer 携带的 Better Auth Session Token | 沿用 [Bearer 会话解析](../apps/api/src/http/context.ts)，忽略 Cookie，复用同一张会话表和撤销规则。     |
| 外部助手 `/api/admin/mcp` | OAuth 2.1 签发给该资源的 JWT 访问令牌   | 校验签名、签发方、受众和有效期，再复核客户端、原员工会话、有效委托和范围。外部调用不给浏览器会话续期。 |

各入口认证后将本地员工注入 `CurrentActor`，调用来源和认证方式由请求上下文记录。部门、角色、Cedar 权限和数据范围按当前本地状态求值。外部 JWT 的 `sid` 仅用于复核原委托，不能赋予请求管理台会话身份。[提案确认](../apps/api/src/features/proposals/service.ts)仍要求本人使用有效的管理台 Cookie 会话。

## 阶段 0　迁回 Better Auth + PostgreSQL + Drizzle

**已定方向。** 所有模板统一使用业务主库的标准 `session` 表。Redis 与 PostgreSQL 仍可作为共享状态后端，继续提供分布式限流、锁、缓存和通知。取消登录会话双写及按状态后端切换会话实现。外部助手按需安装 Better Auth MCP，替换 Keycloak，复用员工账号。无需向后兼容，切换时统一重新登录和授权。

### 0.1 参考实现与取舍

| 参考                                                                                                                                                                                                                                                                                  | 采用方式                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paperclip [会话表](https://github.com/paperclipai/paperclip/blob/6ad86173bf178e4ba0d24a1dcd097b47c6052940/packages/db/src/schema/auth.ts#L13)与[认证装配](https://github.com/paperclipai/paperclip/blob/6ad86173bf178e4ba0d24a1dcd097b47c6052940/server/src/auth/better-auth.ts#L304) | 用 Drizzle 显式映射 user、session、account、verification，通过 Better Auth 读取会话。沿用 Verluma 的 UUID、时间列、设备约束和现有插件。                   |
| Paperclip [应用层缓存](https://github.com/paperclipai/paperclip/blob/6ad86173bf178e4ba0d24a1dcd097b47c6052940/server/src/auth/session-cache.ts#L47)                                                                                                                                   | 该版本有 3 秒、1,024 条上限的进程内缓存，并处理并发请求合并和失效。首版不引入跨请求缓存。若实测查询重复，先复用单次请求结果，再评估缓存的收益与撤销代价。 |
| [Better Auth Drizzle 适配器](https://better-auth.com/docs/adapters/drizzle)与[会话管理](https://better-auth.com/docs/concepts/session-management)                                                                                                                                     | 以仓库锁定版本核对模型、关联和事务支持。使用原生数据库会话，关闭会话 Cookie 缓存。                                                                        |
| [Supabase 会话](https://supabase.com/docs/guides/auth/sessions)与 [Keycloak 持久化实测](https://www.keycloak.org/2024/06/persistent-user-sessions-in-preview)                                                                                                                         | 借鉴按会话 ID 复核有效性、分别测量登录写入和日常请求。独立测量 Verluma，不套用其他系统的吞吐或延迟。                                                      |

### 0.2 迁移顺序

**记录基线。** 对照 Git 快照 `a3ba3bdc^` 的 `libs/db/src/schema/auth.ts` 与 `apps/api/src/infra/auth.layer.ts`，复用已有表设计与关系。先在当前 Redis 版本记录功能行为和同负载性能，保留后续新增的设备绑定、权限、审计和并发保护。按仓库迁移流程分别验证空库与已有库升级。

| 部位                                                                                                                  | 最小改造                                                                                                                                      | 需要保留的行为                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [认证装配](../apps/api/src/infra/auth.layer.ts#L169)                                                                  | 注册 Better Auth session 及 user 双向关系。移除认证实例的 secondaryStorage，让 Drizzle 直接访问主业务库。保持强制读主库和关闭会话 Cookie 缓存 | 登录入口、用户表、Passkey、双因素、现有 Cookie 与 REST Bearer 的职责                |
| [SessionStore](../apps/api/src/infra/session-store.ts#L205)                                                           | 保留调用方使用的按 ID、令牌、用户查询和吊销接口，内部改为同一 PG 表。减少多余缓存索引、双写及存储选择分支                                     | 在线设备列表、单端退出、保留当前设备、全端退出、批量停用、到期过滤和审计            |
| [登录钩子](../apps/api/src/infra/auth.layer.ts#L629)                                                                  | 将账号状态、凭证版本及会话创建放入同一事务边界。核实适配器真实使用事务连接，不能仅在回调中另开事务查一次                                      | 防止旧登录请求在改密、禁用、全端退出后迟到写入                                      |
| [双因素轮换](../apps/api/src/infra/auth.layer.ts#L509)                                                                | 将原会话校验、凭据变更、旧会话删除和新会话创建放在同一事务。确认 SDK 全路径使用该事务后再移除 sessionOverlay                                  | 回滚不能发新 Cookie，旧会话不能被并发续期恢复                                       |
| [员工停用](../apps/api/src/features/users/service.ts#L228)和[本人改密](../apps/api/src/features/auth/service.ts#L186) | 将会话吊销从提交后任务移入业务写事务，覆盖管理员改密、软删、批量操作、注销和提案执行。仅缓存失效与 SSE 通知留在提交后                         | 同一事务内记录审计，断线通知失败不影响下一次访问拒绝                                |
| [设备绑定](../apps/api/src/infra/dbsc.ts#L186)                                                                        | 将设备绑定标记、公钥和刷新序号放在同一会话行或以会话 ID 关联的内部表。按会话有效期与序号原子更新，禁止客户端写入这些字段                      | 短效设备验证、轮换、设备撤销与过期清理。内部字段不可进入会话 API 返回值             |
| [共享状态](../apps/api/src/infra/session-store.ts#L943)                                                               | 保留 Redis 或 PG 的共享限流、锁、SSE、业务缓存。单独接回 Better Auth 的跨实例限流                                                             | 撤掉 secondaryStorage 后，当前 SDK 默认限流存储会转为进程内，不能无意丢掉多实例限制 |
| [后台任务与清理](../apps/api/src/infra/postgres-state.ts#L34)                                                         | 新表按过期时间分批清理，核对令牌外键、设备记录和用户软删。移除旧 state_sessions 探活、清理和模板引用                                          | 过期立即拒绝，后台清理只回收空间                                                    |

### 0.3 写入、撤销与清理

- **事务连接。** 业务侧 SessionStore 通过 [DbService.use](../apps/api/src/infra/db.layer.ts) 复用同一 Fiber 的 CurrentTx，禁止在持锁时另开连接或经 createAdapterDb 回查。用回滚测试证明用户状态、会话吊销和审计共同提交或回滚。删除 withSessionRevocationTransaction 的延迟吊销队列，缓存失效和 SSE 断连通过 db.onAfterCommit 分别执行。单独验证 Better Auth 登录与 TOTP 适配器真正使用预期事务连接。
- **会话代次。** 优先在用户行保存单调递增的 sessionEpoch。登录验证开始时记录代次，插入前在锁内核对代次、账号状态和凭证。全端撤销在同一事务递增代次并删除会话。密码哈希无法覆盖 Passkey 和不改密的全端退出。单端撤销按用户和会话 ID 限定。
- **模型与续期。** 恢复令牌唯一索引、用户及到期索引，核对 Date、UUID 默认值和关联往返。令牌不进入列表、日志或审计。沿用 [设备刷新序号](../libs/db/src/schema/auth.ts) 的非空 bigint 和默认值 0。适配器更新会话时将未过期条件放入 UPDATE，零行命中不得重建或签发新 Cookie。普通续期不得覆盖 DBSC 公钥、绑定状态和序号。
- **共享限流。** 优先通过 rateLimit.customStorage.consume 复用 Redis 或 PostgreSQL 原子计数。生产启动检查跨实例限流存储，验证两实例共享窗口、并发、过期和存储故障。禁止静默退回内存。
- **清理。** 在 [Hatchet 任务](../apps/api/src/features/auth/tasks.ts) 恢复分批删除过期会话，验证积压清理、外键和重复执行。

**清理旧路径。** 验收通过后删除 Redis 会话索引与专用 Lua、旧 PG 会话实现 `postgres-sessions.ts`、旧状态表探活与清理引用。数据库删表安排在回退演练后。保留无关共享状态和业务审计，禁止整库清空 Redis。

### 0.4 验收与切换

- 先在隔离库对照 SDK 和业务读取。覆盖用户名登录、重置密码、TOTP 绑定回滚、Cookie、REST Bearer、打印、AI 长请求和提案。附录四个基础测试文件之外，补跑 [认证](../apps/api/src/features/auth/service.test.ts)、[用户](../apps/api/src/features/users/service.test.ts)和[提案](../apps/api/src/features/proposals/service.test.ts)回归。
- 按 [SSE 默认 30 秒复核](../apps/api/src/http/plugins/sse.plugin.ts)测试 500 和 2,000 条连接，平均约 17 和 67 次复核/秒。两档为试验负载，实际 SQL 次数、集中触发的峰值、池等待、锁等待和清理成本单独记录。
- 在隔离环境分别使用 Redis 和 PostgreSQL 共享状态，测试单设备退出、保留当前设备、全部退出、Passkey、TOTP、DBSC、调岗、禁用和批量撤销。两实例并发测试登录与全端退出、续期与撤销、轮换与事务回滚。撤销事务提交后新请求必须失败，旧请求不能恢复会话。
- 同硬件、同账号分布、同连接池和并发度对比现有 Redis 与标准 PG。分开记录登录、普通认证请求、临近续期、撤销及 SSE 复核的吞吐、P50/P95/P99、SQL 次数、连接池等待、CPU 和错误率。按实际业务峰值和响应目标评估，只有测出瓶颈才试第三组缓存方案。
- 切换前停收外部请求、核对未决操作，停止旧实例写入。旧会话、委托及交接引用全部失效，保留用户、凭证、业务数据与审计。新实例验证重新登录和撤销后恢复流量。主登录失败时回退至已验证版本并清除旧会话可用性，外部入口保持关闭。仅 MCP 异常时单独关闭外部入口。

撤销不一致、设备校验退化或主库负载超出业务目标时暂停切换。阶段 0 独立通过后才启用阶段 1 的插件试验。

## 阶段 1　解除字典绑定

### 1.1 接入内置授权并固定行为

按[官方 MCP 插件](https://better-auth.com/docs/plugins/mcp)配置 JWT 与 MCP，复用内置 OAuth Provider，保留现有 MCP 工具服务器。新增依赖先确认。验证发现地址、资源受众、同意页与撤销入口。关闭 JWT 插件的会话令牌入口 `/token` 和 `set-auth-jwt` 响应头，保留 OAuth 令牌端点。外部模块未安装时无需 OAuth 依赖、路由和密钥。

首期支持原生桌面客户端和 CLI。使用预注册客户端、授权码与 PKCE，绑定回调、最小范围和完整资源地址。复用员工登录页，提供同意和取消授权界面。

| 请求                             | 凭证与验收                                                                                                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 发现与 JWKS                      | 公开读取，不触发员工会话预检。核对 [Fastify 通配路由](../apps/api/src/http/plugins/auth.plugin.ts)之外的根路径发现地址、反向代理前缀和元数据唯一来源                                               |
| 换令牌、内省、协议撤销、用户信息 | 仅对实际启用的端点按协议处理客户端或访问令牌凭证。避免 [handleAuth](../apps/api/src/infra/auth.layer.ts) 把 Authorization 当员工会话预检，附带 Cookie 不得替换主体                                 |
| 授权、同意、员工管理授权         | 仅接受本人浏览器会话，按 [认证钩子](../apps/api/src/infra/auth-hooks.ts) 检查账号状态、强制改密、强制双因素和身份复验。DBSC 短效凭证过期时先恢复设备验证或重新登录，安全恢复原授权请求，失败则停止 |

分别核对回环 redirect_uri、trustedOrigins 和 [CORS](../apps/api/src/http/app.ts)，不扩大管理 API 来源。实测同一出口 IP 并发发现、登录和换令牌时 Fastify 的每分钟 20 次限制与 Better Auth 限流的叠加效果。按实际路由区分网关流量保护与认证操作限流，记录 429。

按启用配置核对 jwks、oauthClient、oauthConsent、oauthAccessToken、oauthRefreshToken 和资源关联模型。逐表验证 generateId: false、UUID 默认值、外键、kid 和 clientId 的映射，仅创建实际需要的表。

**凭证隔离验收。** 分别用同一员工的三种凭证验证各自入口。仅有 Cookie 或 REST 会话令牌不能调用管理端 MCP，MCP 访问令牌不能登录管理台、访问现有用户 REST 接口或确认提案。REST 和 MCP 请求附带其他员工的 Cookie 时，不得切换主体或回退到 Cookie。撤销原会话后，即使 JWT 尚未到期，新的外部调用也必须被拒绝。

### 1.2 按领域授权与发现工具

首个客户端明确配置仅公告或仅字典的只读范围，服务端限制允许范围，超范围请求拒绝。草稿与提案另行显式授权。按[范围选择规则](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#scope-selection-strategy)实测无挑战范围时客户端是否申请全部 scopes_supported。逐项核对请求、同意页、令牌和目录，首次只读请求包含写权限即不通过。首版不新增发现专用范围。新增工具时复核旧委托的可见能力变化。

**范围变更（P0）。** [OAuth Provider 1.7.31](https://registry.npmjs.org/@better-auth/oauth-provider/1.7.31) 的 findConsent 按客户端、用户和 referenceId 查找记录。再次同意可原地替换 scopes 和 resources。追加字典权限时，客户端须请求希望保留的公告范围和新增的字典范围。同意页用业务名称展示最终集合，标出新增、保留和移除项。不得静默补入未请求的权限。客户端只请求字典时，应明确提示公告授权将被移除，允许取消后重新发起。

同一员工用同一客户端在两台设备上依次验证仅公告、公告加字典、缩减为仅字典和取消变更。核对同意记录、令牌、目录和直接调用。旧令牌不因扩权获得新能力，缩权后被移除的能力立即不可用，取消变更保留原授权。

[管理端入口](../apps/api/src/http/plugins/external.plugin.ts)已移除固定的 `dict:read` 挑战。客户端首次只读接入可指定 `notice:read` 或 `dict:read`。[MCP 授权规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)要求客户端重视本次挑战给出的范围。目录元数据描述可支持的范围，不能直接当作首次登录必需的全部权限。

| 状态                                   | 推荐行为                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------- |
| 缺失或失效令牌                         | 401，提供受保护资源元数据，区分未登录与失效                                |
| 用户具备业务权限，确实缺少可追加的委托 | 仅此时返回 403 和 `insufficient_scope`，提示最小范围，提供人工重新授权路径 |
| 本地无权、账号不符合条件、对象不可见   | 维持本地拒绝或隐藏语义，不诱导追加授权，不泄露隐藏资源                     |
| 有效委托但没有可用工具                 | tools/list 成功返回空目录，不强制申请字典权限                              |

若工具未发布或按权限隐藏，客户端无法靠调用它触发追加授权。首次接入文档应直接提供“仅公告”“仅字典”等最小范围示例。[Codex 社区记录 #20518](https://github.com/openai/codex/issues/20518)区分了能解析 403 与能完成授权升级。它是版本相关反馈，不能据此断定所有客户端都失败，也不能假定某一版本能自动恢复。

在[管理端 MCP 测试](../apps/api/src/http/plugins/external.plugin.test.ts)中补齐公告单独授权、字典单独授权、同时授权、均未授权四种场景。分别验证工具发现和直接按名称调用，保留改造前失败证据。继续覆盖已有字典查询、草稿、交接链接、提案和技能。

| 改动位置                                                                                                              | 实施内容                                                                                                |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [外部授权](../apps/api/src/infra/external-authority.ts)与 [MCP 入口](../apps/api/src/http/plugins/external.plugin.ts) | 替换 Keycloak 适配，统一生成委托范围与授权提示，移除全局必需的 `dict:read` 和按字典工具名判断结果的逻辑 |
| [访问检查](../apps/api/src/features/external/service.ts)                                                              | 保留账号状态与委托复核，按已安装工具汇总候选权限并批量求值，移出字典专属的草稿和提案判断                |
| [共享查询](../apps/api/src/shared/agent-query.ts)与[生成器](../libs/registry-plugin/src/generate.ts)                  | 同步解除类型与静态检查中的字典限定，继续验证固定读权限、显式发布、严格输入、输出白名单和名称唯一性      |
| [字典注册](../apps/api/src/features/external-dicts/external.ts)                                                       | 先为手写查询、交接和提案逐项补齐权限与委托检查，再移除入口的字典前置检查，防止公告用户获得字典工具      |
| [审计契约](../libs/contract/src/extensions/external-audit.installed.ts)                                               | 从已注册工具获取真实资源类型，保留 `callId`、`clientId`、委托标识和结果，验证历史字典审计仍可读         |

[公告查询](../apps/api/src/features/notices/agent.ts)调用[管理端详情](../apps/api/src/features/notices/service.ts#L125)，[数据库条件](../apps/api/src/features/notices/repo.ts#L79)是 ID 与未删除。它服务于持有公告管理读权限的人，可核对草稿与撤回状态。试点只验授权独立、输出字段和审计。普通收件人是否能阅读某条公告属于另一业务问题。

[行级隔离夹具](../apps/api/src/http/plugins/external.plugin.scope.test.ts)使用合成数据和测试专用委托、工具注册表，经 MCP 入口调用真实用户与角色查询，验证分页前过滤、总数、单条详情、关联成员和调岗后重查。产品未发布员工查询或对应的 OAuth 范围。

### 1.3 解除模块依赖与验证客户端

[外部入口](../apps/api/src/features/external/module.ts)独立装配。[字典适配层](../apps/api/src/features/external-dicts/module.ts)依赖 `external` 与 `dicts`，负责[管理台交接](../apps/admin/src/features/system/dicts/external-handoff.ts)、[externalDicts.open 契约](../libs/contract/src/domains/external-dicts/admin.ts)、DictHandoffSchema 和字典项提案入口。阶段 4 新增[公告适配层](../apps/api/src/features/external-notices/module.ts)，两者复用[委托复核与交接服务](../apps/api/src/features/external/service.ts)。

**裁剪验证边界。** 在只安装外部助手的派生工程中移除字典适配切片、对应契约、交接前端、专属测试和清单项，重新生成注册表。管理端 MCP 仅注册公告状态查询，管理台使用空交接入口。API 与管理台均通过类型检查和构建，[真实 JWT 公告用例](../apps/api/src/http/plugins/external-auth.test.ts)通过。该试验保留公共接口等功能所需的核心字典模块，不额外引入模板开关。

历史客户端使用 [2025-06-18 传输](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)，当前参考 [2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)。[项目 SDK](../pnpm-workspace.yaml#L62)为 2.6.0。SDK 版本不能代替端到端验证。

- 旧版回归覆盖初始化、POST 及 GET。当前插件对 GET 返回 405 和 `Allow: POST`。新版核对每请求版本、正文元数据、方法与工具名镜像头、版本不支持和头体不一致时的标准错误。实际生产网关仍需复测。
- [当前适配层](../apps/api/src/http/plugins/external.plugin.ts)按[工具错误分类](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)区分未知工具的协议错误与可修正参数的工具错误。保留脱敏，不回显原始输入，隐藏工具与未知工具表现一致。
- 已发布的只读查询用同一投影生成输出契约和结构化内容，保留兼容文本。空值、分页和错误响应分别验证。[官方 SDK 已关闭的问题 #654](https://github.com/modelcontextprotocol/typescript-sdk/issues/654)及[修复 #655](https://github.com/modelcontextprotocol/typescript-sdk/pull/655)说明成功结果验证与错误返回应分开测试，不代表当前 SDK 仍有该问题。

[入口限制](../apps/api/src/http/plugins/external.plugin.ts)为请求体 8 KiB、单次成功工具文本 16 KiB、响应整包 32 KiB。读取 SDK 响应时发现超限即停止，工具目录同样受限。技能名称与说明也占用目录空间。阶段 1 已覆盖临界值与超限测试，阶段 3 验证扩容。

- [裁剪逻辑](../scripts/template/modules.mjs#L156)目前按整个文件选择。一个文件同时声明内外工具时，仅安装外部助手的工程也可能保留整份文件。先验证实际生成工程能构建、无内置助手专属依赖且目录无误，再引入多声明语法。
- [模板测试](../scripts/template/create.test.mjs)覆盖公告查询随任一助手交付，字典精确查询的内置声明只随内置助手交付。除四种消费端组合外，验证裁剪后重新生成、工具重名、技能失去依赖和旧审计读取。

**验收**先确认无字典的外部助手工程能构建并查询公告，再覆盖公告试点、同权但未发布的工具不可用、额外参数被拒绝、出站字段不随数据库扩展、工具发现后撤权再调用失败。验证仅安装外部助手、仅安装内置助手、两者共存和两者均移除的模板组合。回退时撤下公告发布并重新生成。

## 阶段 2　多客户端与员工身份

1. 用 Better Auth 预注册客户端，走授权码与 PKCE。记录 Codex 从发现、登录、同意到首次工具调用的最少配置。移除 Keycloak 的管理凭据、单宿主配置及部署要求。
2. 复用本地员工 ID，校验原客户端、会话 ID、有效同意与当前权限。客户端注册记录作为唯一配置来源。验证撤销后重新同意不会恢复旧链接或未决提案。
3. 首期仅支持原登录会话仍有效的员工委托。登录会话沿用 7 天有效、满 1 天可续期的规则。员工无需保持浏览器打开，外部工具调用不给浏览器会话续期。

### 2.1 访问令牌与委托生命周期

沿用 [Better Auth 用户访问令牌](https://better-auth.com/docs/plugins/oauth-provider/tokens) 默认上限 3,600 秒，限定管理端 MCP 受众和最小范围。首期显式排除 `offline_access`，不签发刷新令牌。到期后由客户端重新走授权码与 PKCE。分别在浏览器会话有效、设备验证过期和已登出时测试，记录能否自动恢复、需几次点击以及是否需要重新登录或同意。

[RFC 9700 §4.14](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14) 要求按客户端风险决定是否签发刷新令牌。若实测频繁中断工作，再按客户端评估。公共客户端须支持刷新令牌轮换或发送方约束，并验证原会话结束与撤销授权后无法继续刷新，不能靠延长访问令牌寿命解决。

**从授权码绑定委托（P0）。** 1.7.31 的 redirectWithAuthorizationCode 保存 sessionId 和 referenceId，兑换时将原会话标识写入 JWT 的 sid。核实 postLogin.consentReferenceId 和 customAccessTokenClaims 能否传递签发授权码时确定的委托版本。不能在兑换时简单取最新同意版本。原生扩展点不足时补最小关联记录，无法可靠绑定时暂停该接入路径。

- `requireMcpAuth` 校验签名、签发方、受众和必要范围。JWT 本地验签无法感知同意撤销，服务端仍须实时复核。
- 每次 MCP 请求、打开交接和确认提案都核对原用户、客户端、原会话、当前同意范围和账号状态，再求 Cedar 权限与数据范围。无 sid 的调用不属于这条员工路径。委托以不可复用的同意记录身份或版本绑定，验证撤销再授权后旧提案与旧令牌不会复活。先实测原生同意记录能否表达这一点，不足时再补最小版本标识。
- 明确两种撤销。退出某设备终止该会话签出的委托。撤销某客户端只终止该员工对该客户端的授权，不能将其他客户端或管理台一起登出。访问令牌自然过期只阻止新调用，未决提案由原委托和本人登录状态复核。
- 第三方工具不持有浏览器设备密钥。登录、同意和人工确认继续走本人浏览器及 DBSC。MCP 访问令牌不能当作管理台会话，也不能充当确认凭证。若企业要求每次操作都有设备证明，首期仅开放只读和提案。

**验收。** 同一会话内分别保留未兑换的授权码、已签发的 JWT、交接链接和待确认提案。撤销后同秒重新同意，验证旧授权码不能换得可用的新委托，其余旧对象均失效。再测缩权后恢复范围、客户端同名重建。仅比较 sid、当前同意是否存在或秒级 iat 均不足以证明授权连续有效。

### 2.2 多人隔离与宿主兼容性

**真实联调顺序**为 Codex、第二个独立 MCP 客户端、Paperclip 调度 Codex，最后用飞书消息触发一次已验证的查询。逐项记录实际使用的客户端身份和员工身份。多个产品共用同一凭据不能证明多客户端隔离。缺少环境的场景标记为未验证。必需宿主无法重新授权时暂停该接入路径。

设甲和乙都在飞书向同一个 Paperclip Agent 派单。若该 Agent 始终用甲的 MCP 登录，两个任务到达 Verluma 时都可能被识别为甲。即使 Cedar 和数据范围计算完全正确，乙的任务也会按甲的范围执行。这是需要排除的部署风险，尚未观察到实际串用。

[飞书访问凭证](https://open.feishu.cn/document/server-docs/api-call-guide/calling-process/get-access-token?lang=zh-CN)区分应用与用户。[Paperclip 的 Codex Adapter](https://docs.paperclip.ing/reference/adapters/codex/)说明了托管运行目录与模型登录继承。该文档没有证明任意 MCP 凭据会自动按飞书发送人切换。模型登录、任务发起人、Verluma 授权用户必须分别核对。

**共享执行器准入（P0）。** [Codex CLI 0.179.0 的 compute_store_key](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/rmcp-client/src/oauth.rs#L1265-L1292) 对普通 MCP 连接主要按服务名称和 URL 区分凭据。不同工作目录或 CODEX_HOME 仍可能共用系统钥匙串。记录实际进程身份、凭据后端和隔离方式，用同名同地址服务验证重启及转派后的员工归属。只记录验证结果，不保存凭据。共享宿主单独验收，未通过时不开放多人使用，不阻塞已验证的个人客户端。

**多人验收。** 由第三方在可信执行环境中选择员工自己的授权上下文。消息正文、模型参数和任务里的用户编号不能决定本地业务主体。Verluma 只认经过验证的委托，不接管第三方任务编排。

| 场景                                     | 要观察的结果                                                             |
| ---------------------------------------- | ------------------------------------------------------------------------ |
| 两名员工，同一个 OAuth 客户端，两个部门  | 同一问题在两人的独立会话中返回各自范围的数据，本地审计记录两个员工       |
| 一名员工，两个独立客户端                 | 撤销 A 的同意后，A 的后续调用、旧交接和待确认操作失效，B 仍可用          |
| 共用执行器交替接单、排队后重启、任务转派 | 没有原员工有效委托时停止并引导重新授权，拒绝借用执行器默认账号           |
| 群聊触发或跨群转发                       | 第三方负责回传受众，首测只向本人回执。用户能查到的数据不应默认发给整个群 |

两客户端测试与两员工测试缺一不可。不能隔离的宿主只标记为单人接入。无人值守任务和机器账号继续排除在本期范围外。

员工调岗后按新范围查询，禁用后所有客户端均拒绝。

## 阶段 3　共享业务能力与开发体验

- 保留 `agent.ts` 贡献共享业务查询，`ai.ts` 处理内置页面、表单和导航，`external.ts` 处理外部交接等特殊行为。先支持同一切片声明多个查询，再复用[现有 CRUD 构造器](../apps/api/src/shared/ai-crud.ts)的分页限制与字段投影。
- 用公告列表验证分页，用字典健康检查验证聚合，用角色成员验证关联查询。分页总数和汇总结果都在范围过滤后计算，关联查询核对两端权限。复杂查询保留专用实现，有足够重复用例再提炼。
- 共享业务技能仅在所需工具全部可用时出现。管理台操作说明留在内置助手。验证撤权后目录和正文均不可访问。
- 扩展现有切片生成示例、领域上下文、注册表检查和[开发指引](../.agents/skills/extend-ai-capability/SKILL.md)。示例默认不对外发布，生成文件不手改。

用小、中、大三组真实声明测量目录字节数、工具结果、中文长字段、技能描述和返回包装开销。对接近上限的工具目录验证稳定分页与客户端翻页。若目标客户端不翻页，按实际授权和业务场景缩小目录。不要简单抬高全局上限。超限应给出缩小查询范围的可操作提示。

- [生成器](../libs/registry-plugin/src/generate.ts#L1848)当前使用外部模块的技能列表，业务目录下新增 Skill 不会自然成为外部技能。显式指定发布入口，按所依赖工具和委托筛选目录与正文。保留工具读取方式，不能假定宿主自动加载。

记录首次连接、并发发现和连续调用的 P50/P95、429、超时和撤销生效时间。不同客户端的并发锁无法替代业务幂等。

**验收**用同一员工分别走内置和外部入口，核对可见记录、分页总数与业务结论，各自验证输出字段。卸载业务模块后工具和技能一起消失。回退时按切片关闭外部发布，不影响管理台。

## 阶段 4　草稿与受控写入

1. 梳理[现有提案服务](../apps/api/src/features/proposals/service.ts)和内置助手审批账本，列出提案类型、旧快照、未决记录和各自的确认入口。试点选择**修改已有公告草稿**。预填只验表单交接。员工在浏览器确认后，调用 [updateNotice](../apps/api/src/features/notices/service.ts#L184) 落库。事务内锁定并比对原版本，若已被修改、发布或撤回则拒绝，禁止自动发布。
2. 业务切片声明输入、权限、预览、目标版本、前置条件、执行和结果投影。共享服务负责状态、来源、幂等、委托复核与审计。业务写入继续调用原 Service。
3. 外部端只生成草稿链接或提案。员工在管理台用本人会话确认，执行前重新核对委托、权限、部门、对象现态和业务规则。原有企业审批继续生效。
4. 新旧流程切换前暂停接收相关提案，按编号核对在途请求。记录最终状态并保留审计，禁止将未决记录自动转换或重新提交。不维护旧版提案执行器。

保留 [提案服务](../apps/api/src/features/proposals/service.ts#L222)按员工、来源、客户端、操作和请求键区分重试的机制。确认事务内复核委托及业务状态，验证撤销与确认的并发顺序。撤销先提交则禁止执行，业务先提交则保留结果和审计。

| 补测场景                           | 通过条件                                                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 外部创建提案后回执丢失             | 原客户端同键重试，返回原提案 ID 和当前状态，不重复创建                                                                                  |
| 管理台确认后回执丢失               | 本人按提案 ID 查询终态和结果，重复确认不重复写入或产生第二份执行业务审计                                                                |
| 已送审的公告草稿被修改             | 确认前提示需重新送审。锁内复用 [noticeVersion](../apps/api/src/features/notices/queries.ts#L8) 比对，旧审批不能发布新稿，新稿可重新送审 |
| 同键改内容、跨员工或跨客户端       | 内容变化按冲突处理，不同主体不会读到对方回执。跨客户端业务去重另由领域约束保证                                                          |
| 同一委托追加无关范围或重新登录     | 明确原摘要是否仍有效，冲突时引导核对旧回执，禁止自动换键再提交                                                                          |
| 旧提案遇到部署升级、撤权或重新绑定 | 按原版本核对，停止无效操作，保留历史查账路径                                                                                            |
| 公告草稿保存、员工确认、企业审批   | 三步分别验收。外部宿主没有确认工具，不能绕开原业务审批                                                                                  |

**验收**覆盖确认前无业务写入、拒绝、链接过期、跨用户打开、撤权、对象变化、并发确认、超时重试和事务失败。重复确认最多执行一次，能从本地调用编号查到提案及最终业务审计。回退时停收新提案，逐笔核对未决状态，不重放已完成操作。

## 交付检查

- 每阶段先运行 `pnpm run verify --changed --plan` 核对范围，再运行 `pnpm run verify --changed`。注册表变化运行 `pnpm run gen` 和 `pnpm run gen:check`。工具或指引变化补跑 `pnpm run agent:check`，脚本变化补跑 `pnpm run verify --scripts`。
- 按[测试指南](testing.md)补齐真实服务、模板组合和管理台确认链路，最终运行 `pnpm run check:ci`。分别记录自动化结果与第三方真实联调结果。
- 新增依赖、静态 Cedar 策略或工程门禁等受限变更遵循[仓库约定](../AGENTS.md)。同步更新实际接入文档、部署配置和双语 README，未完成的能力不写成已支持。

## 附录 A　会话选型与复现实验

研究日期为 2026-12-23。基线为仓库已安装的 Better Auth 1.7.31，以及同版本 [MCP 发布包](https://registry.npmjs.org/@better-auth/mcp/1.7.31)、[OAuth Provider 发布包](https://registry.npmjs.org/@better-auth/oauth-provider/1.7.31)。以下为决策前的版本证据，插件发布包与仓库已安装依赖分开核对。

1. [MCP 插件](https://better-auth.com/docs/plugins/mcp)将 OAuth Provider 配置为 MCP 授权服务器，并提供资源保护帮助函数。它不替代工具服务器、Cedar、数据范围、审批或本地审计。发布包 `mcp/dist/index.mjs` 第 180–194 行调用 `oauthProvider`，不应再重复挂第二个 Provider。
2. [OAuth Provider 文档](https://better-auth.com/docs/plugins/oauth-provider)要求使用次级存储时启用数据库会话。[社区讨论 #6987](https://github.com/better-auth/better-auth/issues/6987)和[已合并修复 #7000](https://github.com/better-auth/better-auth/pull/7000)解释了按会话 ID 查询的需要。发布包 `oauth-provider/dist/authorize-J-KKLn2h.mjs` 第 7583 行检查初始化时的 secondaryStorage 与 storeSessionInDatabase 配置。第 2379–2390 行授权码兑换按 sessionId 读取数据库会话和到期时间。不能只改配置绕过初始化检查。
3. 快照 `e3d751b6` 的认证配置把会话交给 `secondaryStorage`，关闭数据库会话。[环境配置](../apps/api/src/infra/env.ts#L110)支持 Redis 与 PostgreSQL 两种状态后端。旧版 `postgres-sessions.ts`通过独立 SQL 访问 [state_sessions](../libs/db/src/schema/legacy-sessions.ts)，含文本 ID、序列化数据及设备字段。旧认证适配器未注册标准 session 模型。切换状态后端并不满足 Provider 的查询契约。
4. [Better Auth 会话说明](https://better-auth.com/docs/concepts/session-management)和本地 `better-auth/dist/db/internal-adapter.mjs` 第 392–429 行显示，次级存储命中时先用其中的数据，未命中时是否回查数据库由两项配置共同决定。当前项目多个业务入口直接操作 SessionStore，不能假定两处状态自动同步。

在 apps/api 下用已安装的 Better Auth 和官方内存适配器创建虚构用户及会话。Map 模拟次级存储。两个会话分别模拟单侧记录消失。读取结果指 `internalAdapter.findSession` 是否返回对象，数据库结果为按 ID 查询且未到期。每种模式调用正式 `deleteSession` 后，两种读取均无有效会话或对应模型不存在。

| 模式                                 | 次级记录消失后普通读取 | 同时数据库行仍有效 | 仅删除数据库行后普通读取 |
| ------------------------------------ | ---------------------- | ------------------ | ------------------------ |
| 仅次级存储                           | 无                     | 无 session 模型    | 不适用                   |
| 双写，默认回查                       | 有                     | 是                 | 有                       |
| 双写并开启 preserveSessionInDatabase | 无                     | 是                 | 有                       |
| 仅数据库                             | 有，未配置次级存储     | 是                 | 无                       |

这里验证了两种读取路径可能分歧，没有证明现网存在错误。未模拟网络异常、Redis Lua、PG 锁、Cookie 校验或完整 OAuth 交换。次级存储返回空和抛出异常也不是同一种情况。实际风险是把当前仅清理状态服务的吊销逻辑与新增数据库会话混用。保留数据库行的模式同样需要同步更新其过期时间。

<details>
<summary>复现实验，命令在 apps/api 下执行，不连接实际服务</summary>

```sh
node --input-type=module <<'JS'
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { randomBytes } from "node:crypto";
for (const mode of ["secondary", "dual", "preserve", "database"]) {
  const db = { user: [], session: [], account: [], verification: [] },
    kv = new Map();
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: randomBytes(48).toString("hex"),
    database: memoryAdapter(db),
    ...(mode === "database"
      ? {}
      : {
          secondaryStorage: {
            get: async (k) => kv.get(k) ?? null,
            set: async (k, v) => {
              kv.set(k, v);
            },
            delete: async (k) => {
              kv.delete(k);
            },
          },
        }),
    session: {
      storeSessionInDatabase: mode !== "secondary",
      preserveSessionInDatabase: mode === "preserve",
    },
  });
  const { internalAdapter: a, adapter: b } = await auth.$context;
  const u = await a.createUser({
    name: "fixture",
    email: "fixture@example.test",
    emailVerified: false,
  });
  const s = await a.createSession(u.id);
  const check = async () => [
    !!(await a.findSession(s.token)),
    mode === "secondary"
      ? null
      : (await b.findOne({ model: "session", where: [{ field: "id", value: s.id }] }))?.expiresAt >
        new Date(),
  ];
  const other = await a.createSession(u.id);
  if (mode !== "secondary")
    await b.delete({ model: "session", where: [{ field: "id", value: other.id }] });
  const dbOnlyRemoved = mode === "secondary" ? null : !!(await a.findSession(other.token));
  const initial = await check();
  kv.delete(s.token);
  const missed = await check();
  await a.deleteSession(s.token);
  console.log(mode, JSON.stringify({ dbOnlyRemoved, initial, missed, removed: await check() }));
}
JS
```

</details>

## 附录 B　历史验证范围与旧方案成本

以下为 2026-12-23 的记录。Keycloak 四阶段方案已由正文取代，旧方案的部署要求不再适用。

旧 Keycloak 适配使用单宿主、受限客户端标识格式、UUID 主体和特定管理 API。历史实现可用 `git show e3d751b6:apps/api/src/infra/external-keycloak.ts` 查看。[MCP 授权](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)允许预注册。[Keycloak 官方集成说明](https://www.keycloak.org/securing-apps/mcp-authz-server)将 CIMD 和 Resource Indicators 标为实验能力，说明了使用 Audience Mapper 的部署方式。

一次正常委托检查在旧实现中包含内省、管理凭据交换和四个管理查询，共六次授权服务请求，最后四项并行。[并发锁](../apps/api/src/http/plugins/external.plugin.ts)按客户端和员工散列槽分组，同一员工从不同客户端调用不共享此锁。

**旧入口实测。** 本机 Codex CLI 0.179.0 的帮助列出了预注册客户端 ID、资源地址和注册策略参数，与[客户端源码](https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs)相符。管理端 MCP 定向测试 7/7 通过。其[授权服务为模拟实现](../apps/api/src/http/plugins/external.plugin.test.ts#L53)，[请求为手工注入](../apps/api/src/http/plugins/external.plugin.test.ts#L134)。不能据此宣称新版协议、生产容量和多平台联调通过。

**历史证据。** 本次查阅 Git 快照 `6041c67f` 中已移除的试点记录第 187、195、309 行。记录显示 Keycloak 26.4.7、Chromium 授权码与 PKCE、Codex CLI 0.178.0 App Server 曾跑通字典工具、技能读取、重复提案与撤销。确认环节注入 Cookie 上下文，Redis 和 Hatchet 使用替身。未证明宿主内置登录、人工点击、多人隔离或当前工作区的全链路。可用以下只读命令复核。

```sh
git show 6041c67f:docs/agent-pilot.md | sed -n '187,195p;309p'
pnpm test apps/api/src/http/plugins/external.plugin.test.ts
```

研究时仓库四个测试文件共 64 项通过。以下命令不代表新架构已通过测试。

```sh
pnpm test apps/api/src/infra/session-store.test.ts apps/api/src/infra/dbsc.test.ts apps/api/src/http/plugins/auth.plugin.test.ts apps/api/src/http/plugins/external.plugin.test.ts
```

当时读取发布包源码，运行 Better Auth 内存实验和既有测试，没有安装 MCP 插件、变更数据库或运行新的真实 OAuth 客户端联调。新增依赖、迁移及实际切换均不在本次研究范围。
