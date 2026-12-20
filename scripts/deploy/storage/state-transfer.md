# 共享状态停机切换与回退

`pnpm state:transfer` 在 Redis 或 Valkey 与 PostgreSQL 18 之间冷切共享状态。迁移不改源端数据，不更新部署配置，也不启动服务。全部用户需要重新登录和绑定设备。新装直接选择 `STATE_PROVIDER` 即可。

## 维护前准备

1. 升级到支持两个后端的同一应用版本。保持原后端，先由迁移所有者执行新增迁移。验证数据库、配置和状态恢复演练，记录源端与目标端的实例、库名和应用版本。
2. 安排维护窗口，通知用户。关闭入口和新任务投递，等待在途请求、AI 流、模型用量结算与补偿、任务和租约结束。停止所有 API、Worker 和定时任务写入方，禁止旧进程自动重启。对整个站点做一致备份，隔离保存并核查。只为迁移启动两端数据库。
3. 使用同一业务库的 PostgreSQL 18 主库和 Verluma 专用的单主 Redis 7+ 或 Valkey 8.1 逻辑库，禁止指向只读副本、Redis Cluster 或共享键空间。时钟须同步，工具要求两端时差加本轮通信耗时不超过 500 毫秒。为计数和脚本预留足够内存，使用 `noeviction`。
4. **目标必须为空**。Redis 目标必须是新的独立库。PostgreSQL 目标要求 `state_entries`、`state_sessions`、`state_events`、`state_leases`、`state_usage` 五张表均无任何行，包括已过期行。若已有旧状态，请在隔离环境从当前一致备份恢复业务库，保留这五张表的结构和授权，排除它们的数据。核验业务数据与权限，再以该新库为目标。禁止为通过预检清空已有实例。
5. 由凭据管理工具注入专用环境变量 `STATE_TRANSFER_POSTGRES_URL` 和 `STATE_TRANSFER_REDIS_URL`。使用应用账号或专用维护账号，Redis 地址显式指定逻辑库号，形式如 `rediss://账号:密码@域名:6379/1`，不接受查询串。PostgreSQL 账号需要读表和取得表锁的权限，写入方还需对 `state_entries` 有插入权限。Redis 需要建连、`SELECT`、`ROLE`、`TIME`、`DBSIZE`，源端还需 `SCAN`、`EXISTS`、`GET`、`PEXPIRETIME`、`ZCOUNT`、`HVALS`，目标端需要 `EVAL`、`GET`、`PEXPIRETIME`、`SET`、`DEL`。不要将凭据放进命令参数、提交记录或调试日志。

## 预检和执行

默认只预检。预检也会短暂锁住状态表和业务库验证表，应在停写后执行。检查预检输出中的方向、登录计数、版本数和日用量记录数，确认与源端盘点一致。以下命令按实际方向选一组。

```bash
# Redis 或 Valkey 到 PostgreSQL
pnpm state:transfer --from redis
pnpm state:transfer --from redis --apply --stopped --backed-up

# PostgreSQL 到新的 Redis 或 Valkey 逻辑库
pnpm state:transfer --from postgres
pnpm state:transfer --from postgres --apply --stopped --backed-up
```

离线现场可以直接运行已导入的同版本 API 镜像。以下命令由运维账号设置 `TRANSFER_NETWORK`、`API_IMAGE` 及上述两项连接变量。两端数据库需在该隔离网络内可达，内网 CA 另行只读挂载并指定 `NODE_EXTRA_CA_CERTS`。核对预检后在命令末尾追加 `--apply --stopped --backed-up`。

```bash
docker run --rm --pull never --network "$TRANSFER_NETWORK" \
  -e STATE_TRANSFER_POSTGRES_URL -e STATE_TRANSFER_REDIS_URL \
  "$API_IMAGE" node apps/api/dev/state-transfer.mjs --from redis
```

| 状态                                                                                            | 操作                                                                                            |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 有效登录失败计数、锁定、权限全局与用户版本、AI 每日已用量                                       | 只迁这些计数，保留作用域、整数值、绝对过期时间和无期限版本。跨到 Redis 后到期时间向上取整至毫秒 |
| HTTP、认证、操作复验与外部助手限流，OTP 防重放，AI 请求去重与滑动窗口                           | 等待有效窗口到期，再次预检                                                                      |
| 活动租约、AI 活动流、未过期预留、业务库 `verification` 中有效的挑战或设备信任记录               | 阻断切换。等待到期或先按现有受控流程完成吊销与对账。预留过期并不能证明模型账单已结算            |
| 缓存、会话、会话索引与撤销水位、DBSC 绑定、验证码、复验凭证、外部交接票据、广播和已完成步骤标记 | 不复制。禁止回灌旧状态或重放旧步骤                                                              |
| 无法识别的键、异常计数、期限错误                                                                | 停止并核对应用版本、库和数据完整性                                                              |

一次最多检查 50,000 个 Redis 键或 PostgreSQL 有效条目，最多写入 10,000 个计数且 JSON 总量不超过 4 MiB。超过限制需单独设计迁移。工具在 PostgreSQL 锁内检查目标或读取源端。Redis 作为源时复读计数，作为目标时在同一 Lua 脚本检查空库、逐个条件写入并核验。整个操作依赖维护窗口，跨库没有分布式事务。

## 放行和回退

- 命令成功后核对各类数量和抽样到期时间。统一修改全部角色的 `STATE_PROVIDER`。选择 `postgres` 时移除 `REDIS_URL`，选择 `redis` 时填入本次新库的地址。部署预设的 Valkey 默认使用 0 号库，若继续用该预设，须用新实例和新卷。隔离旧库和旧配置，禁用旧进程。确认旧会话、设备证明和复验票据失效，再测试重新登录、锁定、撤权、HTTP 限流、AI 额度及 API 与 Worker 广播，最后恢复业务。
- 非零退出一律保持停写。PostgreSQL 插入异常会回滚事务，Redis 脚本在命令失败时只撤销本次写入。断连或宿主机故障可能发生在提交之后，不能仅凭退出码推断目标为空。核查两端，结果不明时隔离本次目标，使用新的空目标重试。
- 切换前取消维护时，确认原配置和数据未动再恢复原服务。切换完成后需回退时，重新停写、排空、备份，从**当前权威后端**向全新目标反向迁移。不要把保留的旧源库直接重新接入，避免恢复已吊销的会话和已消费的凭证。
- 源码环境中执行 `pnpm state:transfer:check` 可在两个临时容器演练双向切换、全流程阻断、过期时间与配额对账、权限拒绝和事务回滚。只回收本次启动的容器和匿名卷。
