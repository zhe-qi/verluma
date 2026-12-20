# 工作流引擎

## 开发与离线预置

`pnpm dev` 默认由 API 开发入口通过 [TypeScript SDK](https://docs.hatchet.run/reference/typescript/embedded) 启动 Embedded。已有的 `HATCHET_PROVIDER=real` 继续使用外部引擎，旧开发配置中的 `stub` 自动改用 Embedded。`pnpm dev:lite` 和 `pnpm dev:lite api` 始终使用独立的 Embedded、PGlite 业务库、本机文件和进程内状态。两种 Embedded 模式都在 API 进程内注册 Worker，设置 `APP_ROLE=all`。要拆分进程，先用 `pnpm setup --workflows` 配置外部引擎并使用普通开发入口。

支持普通用户运行的 macOS 和非 Alpine Linux，CPU 架构为 arm64 或 x64。其他平台请使用普通开发入口连接外部引擎。首次启动需要可用的 `curl`、`unzip` 和 HTTPS 网络。项目锁定 [hatchet-embedded v0.123.4](https://github.com/hatchet-dev/hatchet-embedded/releases/tag/v0.123.4) 以及其内置数据库所需的 [PostgreSQL 18.3.0](https://repo1.maven.org/maven2/io/zonky/test/postgres/) 运行文件，逐次检查 SHA-256。更换版本时要一起核对引擎引用的 Go 模块、数据库版本、各平台发布摘要和持久化数据兼容性。

在与目标计算机系统及架构相同的联网机上运行以下命令，使用仅当前用户可写的绝对路径。默认缓存目录为仓库的 `.cache/hatchet-assets`。

```sh
export VERLUMA_HATCHET_CACHE="$HOME/verluma-engine-cache"
pnpm hatchet:assets
tar -C "$VERLUMA_HATCHET_CACHE" -cf hatchet-assets.tar .
```

在内网开发机上准备好相同的项目版本和依赖，将归档解入新目录，保留权限和隐藏文件。下列命令禁止下载，缺文件或校验失败时会停止启动。生产离线包使用 Lite 镜像，无需这份缓存。

```sh
export VERLUMA_HATCHET_CACHE="$HOME/verluma-engine-cache"
mkdir -m 700 "$VERLUMA_HATCHET_CACHE"
tar -C "$VERLUMA_HATCHET_CACHE" -xpf hatchet-assets.tar
export VERLUMA_HATCHET_OFFLINE=1
pnpm hatchet:assets
pnpm dev:lite
```

- 工作流历史分别位于 `.cache/dev-hatchet` 和 `.cache/dev-lite/hatchet`。后者跟随 `VERLUMA_DEV_LITE_DIR`。业务库与引擎库相互独立。首次开机要初始化数据库和迁移，期间管理台会等待 API 就绪。
- 开发引擎的 REST 端口可能监听所有网卡。仅在可信开发网络运行，主机防火墙应阻止其他设备访问开发端口。启动时禁用自助注册和基础登录，并为本次进程生成一次性管理员密码。SDK 在独立 HOME 中启动，CLI 配置目录只读，出现无法注册本地 CLI profile 的提示不影响任务执行。连接令牌通过进程间通信传递。
- 结束开发服务时等待引擎及其 PostgreSQL 退出，避免立即复用数据目录。开发引擎退出或连续三次健康检查失败时停止 API。异常断电后先确认相关进程均已停止并备份目录，再检查数据目录旁的 `*.running` 锁文件、`data/postmaster.pid` 与 `data/PG_VERSION`。不要将已有 PostgreSQL 数据目录指定为引擎目录。
- **仅在确认可以清空轻量开发数据时**使用 `pnpm dev:lite --reset`。它会一并移除 PGlite 业务库、上传文件和该轻量环境的工作流历史。普通开发引擎和二进制缓存独立保留。

预置后的自动验收使用全新的临时目录，启动两次真实引擎，分别断言瞬时失败后的第二次执行、停 Worker 后入队的任务在引擎重启后继续执行、分钟级定时任务触发和退出时释放进程锁。验收中首次尝试的任务错误是预期结果。

```sh
VERLUMA_TEST_HATCHET_EMBEDDED=1 pnpm test apps/api/dev/hatchet-engine.integration.test.ts
```

## 单机生产

[Hatchet Lite](https://docs.hatchet.run/self-hosting/hatchet-lite) 由部署工具合并本目录的 Compose 文件。默认镜像固定到版本和摘要，离线时使用交付清单中的本地镜像。Lite 与业务库共用 PostgreSQL 18 服务，独占 `hatchet` 账号和同名数据库。初始部署使用独立生成的 `HATCHET_DB_PASSWORD`、`HATCHET_ADMIN_PASSWORD`，这两个凭据不传给 API 或 Worker。引擎配置和签名密钥保存在 `hatchetconfig` 卷。

在仓库根目录或离线包根目录运行部署工具。遵循[部署说明](../README.md)配置域名、证书及各外部服务，首次执行 `install` 时工具等待 `/api/ready`、通过容器中的 `/hatchet-admin token create` 签发令牌并保存至受限的部署文件。两种进程模式均使用 `HATCHET_PROVIDER=real`。令牌中的地址指向 Compose 内网的 `hatchet-lite:7077` 和 `http://hatchet-lite:8888`，默认不发布控制台、REST 或 gRPC 端口。明文传输仅用于同机受控的私有容器网络。

在令牌到期前安排轮换，按实际令牌的到期时间告警。先保留当前配置的加密备份，再更新令牌并让所有进程重新载入。确认 Worker 注册、真实业务任务和积压队列恢复后，在引擎中撤销旧令牌。避免在终端、CI 日志或工单中输出令牌。

```sh
node scripts/deploy/manage.mjs rotate-token /srv/verluma
node scripts/deploy/manage.mjs start /srv/verluma
node scripts/deploy/manage.mjs status /srv/verluma
```

升级前停止写入和调度，等待在途任务结束。同一恢复点备份业务库、Hatchet 库、`hatchetconfig` 卷、部署配置及其他状态和文件存储。Lite 启动会执行自身迁移，回滚时在新环境恢复整组旧版本快照和对应镜像，避免直接用旧程序读取已升级的引擎数据库。核对审批等待、定时任务、outbox 积压、导入导出和通知，确认无重复副作用再切换入口。

### 重试计数

Hatchet v0.123.4 在[内部重新分配任务时也会增加计数](https://github.com/hatchet-dev/hatchet/blob/v0.123.4/pkg/repository/sqlcv1/tasks.sql#L521-L522)。SDK 的 `retryCount()` 包含这部分次数。Worker 停机恢复后，日志中的 `attempt-5` 有可能对应业务处理器的首次执行。审批执行和导出目前依据总次数判断是否已到最后一次重试。遇到多次调度后又发生瞬时业务故障，可能提前记录失败。请按工作流运行 ID 核对实际投递、业务记录和失败原因，再从审批页重试或重新发起导出。

## 外部集群

部署时选择 `--cluster`，由运营方提供可用的 Hatchet 集群、备份及恢复能力。填写集群签发的 `HATCHET_CLIENT_TOKEN`，使用 `HATCHET_CLIENT_TLS_STRATEGY=tls`。确认令牌内的 API 和 gRPC 域名可由 API 与 Worker 解析和访问。必要时在运行环境中显式提供 `HATCHET_CLIENT_API_URL` 与 `HATCHET_CLIENT_HOST_PORT`，并通过 `HATCHET_CLIENT_TLS_ROOT_CA_FILE` 指向容器内的受信 CA 文件。在内网环境通过内部 DNS、时间同步和证书服务检验这些连接。各实例使用同一租户及命名空间，禁止同时连接两个独立引擎处理同一业务库。
