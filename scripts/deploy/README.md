# 单机生产部署与内网交付

运行策略可放在实例目录的 `certificates/verluma.json`，在 `runtime.env` 设置 `VERLUMA_CONFIG_FILE=/certificates/verluma.json`。该目录由 API 和 Worker 只读挂载，并随实例备份恢复。文件须允许容器运行账号读取，不能写入密钥。

凭证可单独放在实例目录的 `.env.secrets/`，仅向 API 和 Worker 只读挂载为 `/run/secrets/`。例如把认证密钥原值写入 `.env.secrets/auth`，在 `deploy.env` 清空 `BETTER_AUTH_SECRET`，在 `runtime.env` 设置 `BETTER_AUTH_SECRET_FILE=/run/secrets/auth`。文件只写一行原值，不加引号，限制读取权限并确保容器运行账号可读。外部存储和外部 Hatchet 同样支持文件，内置服务仍由向导管理。轮换后重启两个进程。

在 Linux 同架构主机准备 Docker Engine、支持 `env_file.format: raw` 的 Compose v2.30+ 和 Node.js 26。离线包也提供 Linux Node.js。工具只调用 Node 内置库与 Docker，不依赖现场 npm 安装。请用专用运维账号，限制 Docker 控制权。单机存在主机故障停机窗口。

## 新装

在联网构建机执行以下命令，或直接使用下节离线包。为具体版本使用独立镜像标签，构建与运行均从项目根目录执行。

```bash
docker build -t verluma-api:local .
docker build -f apps/admin/Dockerfile -t verluma-admin:local .
node scripts/deploy/manage.mjs init /srv/verluma/site --interactive
node scripts/deploy/manage.mjs plan /srv/verluma/site
```

父目录须已存在，配置、备份和交付目录必须位于工程外，不能复用已有目录。`init` 在现场生成随机项目名、独立数据库密码、认证与存储密钥。向导可使用下列参数直接选定，`pnpm template create --out <新目录> --tables csv,excelize` 也接受同一组预设并将非敏感选项保存到 `scripts/deploy/preset.json`。

| 选择                  | init 或 pack 附加参数                  | 附加卷或外部依赖                    |
| --------------------- | -------------------------------------- | ----------------------------------- |
| Redis 和外部 S3       | 无                                     | valkeydata，外部桶                  |
| Redis 和本地存储      | `--storage versitygw`                  | valkeydata、versitydata、versityiam |
| PostgreSQL 和外部 S3  | `--state postgres`                     | 外部桶                              |
| PostgreSQL 和本地存储 | `--state postgres --storage versitygw` | versitydata、versityiam             |

默认启动单进程 `all`，`--split` 使用相同镜像和运行配置拆分 API、Worker。所有组合都保留 PostgreSQL 18 的 `pgdata` 和独立账号及数据库的 Hatchet Lite，另保存 `hatchetconfig`。`--cluster` 改接自管集群，需提供实际令牌及 TLS 参数，集群安装、升级、备份和恢复由使用方负责。不要手动给现有卷切换预设。

1. 将 `deploy.env` 的 `ADMIN_ORIGIN`、`S3_ENDPOINT` 改为实际 HTTPS 来源，不带尾斜杠。外部 S3 还要填私有桶、区域、路径样式和应用密钥，预先验证版本、CORS、校验和与条件写。使用 VersityGW 时保持独立卷标识与随机账号，服务只映射 `127.0.0.1:19000`。禁止复用 Silo 数据卷。
2. 在 `runtime.env` 填内网 OTLP 采集器、可信反代地址和已安装模块配置，值按原文传递，不加引号。若保留 AI，提供实际模型、容量和凭据。身份源、外部助手、日志转发和 Webhook 必须连接内网服务或关闭。不要将所有者或其他管理凭据写入此文件。内部 CA 证书放在 `certificates/ca.pem` 并在 `runtime.env` 启用 `NODE_EXTRA_CA_CERTS=/certificates/ca.pem`，客户端另行安装信任链。
3. 反向代理将管理台来源的 `/api/`、`/webhooks/` 和 `/.well-known/` 路由到 `127.0.0.1:13000`，其他页面路由到 `127.0.0.1:18080`。SSE 关闭缓冲，透传身份验证头。对象域名需由浏览器、API、Worker 同时解析，代理保留 Host、原始路径、查询和签名头，禁止记录签名参数。拒绝在公网暴露数据库、Valkey、Hatchet 或网关管理端口。
4. 执行 `node scripts/deploy/manage.mjs install /srv/verluma/site`。只在独立新卷创建业务库、迁移、初始化并启动。生产最小种子只使用 `SEED_SUPER_ADMIN_PASSWORD` 创建 `admin`，首次登录立即修改密码并移除该初始值。Lite 令牌由工具签发并保存，过期前用 `rotate-token` 轮换后执行 `start` 并核对两角色，随后撤销旧令牌。
5. 用 `status` 查看服务、卷可用空间和 inode。用 `stop` 停机、`start` 启动，均传同一配置目录。用 `/readyz` 验证 API 就绪，`/healthz` 验证进程存活。独立 Worker 无 HTTP 健康端点，工具从本次启动日志核对注册成功。运行期另监控引擎心跳、真实任务的排队时间、失败率、最近一次 outbox 成功和业务终态。首次安装中断后核实失败步骤和卷状态，禁止通过删除卷重试。

详细操作见[工作流引擎](workflow/README.md)、[对象存储与双向迁移](storage/README.md)和[状态切换与回退](storage/state-transfer.md)。状态工具在 API 镜像内，运维容器从 `/app` 执行 `node apps/api/dev/state-transfer.mjs`，只使用专用连接。

<!-- module:external -->

## 外部助手

管理端 MCP 默认关闭。完成数据库迁移后，在独立运维进程中运行 `node apps/api/dist/external-register.js`。设置与 API 一致的 `NODE_ENV`、`APP_PUBLIC_URL`、`ADMIN_ORIGIN`、`BETTER_AUTH_URL`、`BETTER_AUTH_SECRET`，以 `EXTERNAL_REGISTER_DATABASE_URL` 明确指定目标库的应用账号连接。不要把该运维变量写入长期运行配置。

登记命令和 API 均设置 `EXTERNAL_ENABLED=true`，通过 `VERLUMA_CONFIG_FILE` 指向各自可读的同一份配置。将下例合并到 JSON 文件，按真实客户端修改后登记。旧的 `EXTERNAL_CLIENTS` 仍兼容，请勿与文件清单同时使用。

```json
{
  "external": {
    "clients": [
      {
        "clientId": "notice-cli",
        "name": "公告查询",
        "redirectUris": ["http://127.0.0.1:41827/callback"],
        "scopes": ["notice:read"]
      }
    ]
  }
}
```

上例只允许按 ID 核对公告。批量查询另加 `notice:list`，预填另加 `notice:draft`，修改提案另加 `notice:propose` 并启用 `AGENT_WRITES=enabled`。回退前切到 `drain` 停收提案，逐笔核对在途操作。预填不受提案开关控制，独立撤下对应范围。

每次同步都需提供该签发方与资源的完整清单。移除客户端会撤销其授权，缩小范围或修改回调需要员工重新同意。核对登记结果后再启用 API。临时关闭入口可将 `EXTERNAL_ENABLED` 改为 `false` 并重启。清空全部登记需在运维进程中同时指定空数组和 `--clear`。反向代理不得记录含授权参数的请求查询串。

<!-- endmodule -->

<!-- module:printing -->

## 打印

API 镜像已包含 Typst、中文字体、模板和许可。离线构建前，在联网机运行 `pnpm build:printing --target linux-arm64`，将 `libs/typst/bin/linux-arm64` 目录复制到构建上下文的 `libs/typst/offline/linux-arm64`。x64 架构将两处路径和目标参数中的 `linux-arm64` 换成 `linux-x64`。用 `--build-arg TYPST_OFFLINE=1` 禁止打印资源下载。对只读根文件系统提供私有可写的 `/tmp`。发布前用 `docker run --rm --read-only --network none --tmpfs /tmp:rw,noexec,nosuid,size=64m verluma-api:ci node /app/apps/api/dist/printing-check.js` 校验模板并生成中文 PDF。

<!-- endmodule -->

<!-- module:excelize -->

## Excelize 组件

从锁定源码用 Go 1.27.5 构建并离线交付 `/app/bin/verluma-excelize`。标准流协议 v3 须随 API 和 Worker 同步升级，握手拒绝旧程序。非容器部署设置绝对路径 `EXCELIZE_BIN_PATH`，另挂有容量限制的私有可写临时卷。

<!-- endmodule -->

<!-- module:csv -->

## Rust CSV 组件

使用 Rust 1.92.0 构建 WASM 和配套 Worker，镜像内位于 `/app/apps/api/dist/csv/`。非容器部署设置绝对目录 `VERLUMA_CSV_ASSET_DIR`，同时更换这两项资产。

<!-- endmodule -->

<!-- module:context-engine -->

## 知识库文件与个人偏好

基础上传支持 TXT 和 Markdown，表格需要相应组件。原 `CONTEXT_PARSER` 不再生效。独立内网 Docling 只在目标环境按格式验收后配置，未通过的格式保持关闭。个人偏好仅在同时安装 AI 时可用，`CONTEXT_HINDSIGHT_MODE` 缺省为 `disabled`。独立服务、网络许可、密钥与模型不随镜像分发。故障时分别撤去 Docling 的受影响格式、关闭记忆模式并重载进程，保留历史映射和待清理记录。

<!-- endmodule -->

<!-- module:exports -->

## 文件任务

先停旧投递并核对所有在途任务和对象引用，禁止清空业务表或清理仍被引用的源。发布前在隔离库完成迁移验证。文件处理需要在运行配置文件设置 `transfers.budget`，未配置时保持关闭。用目标机完成最坏组合压测后，再设置单个 Worker 的 `HATCHET_WORKER_SLOTS`、单任务成本、进程与线程数、超时及内存和临时卷预算。独立部署 API 与 Worker 时使用同一版文件和任务策略，清单中的程序或 WASM 缺失时停止发布。拆分部署时 API 从共享状态读取 Worker 心跳，5 秒刷新、15 秒过期。不同部署要隔离状态，同一部署内所有 Worker 要使用相同组件清单。

卸载前在业务库执行以下只读查询，按任务 ID 核对仍需的组件。旧任务未登记问题报告格式时沿用 XLSX。先停止受理，排空或暂停在途任务，保留已生成文件。回滚时同时恢复匹配的服务、程序和协议资产，以原任务 ID 重试，禁止改写格式或清空任务表。

```sql
SELECT id, stage, format::text AS source_format, NULL AS report_format
FROM export_jobs WHERE status IN ('pending', 'running')
UNION ALL
SELECT id, stage, lower(substring(original_filename FROM '[^.]+$')),
       coalesce(policy->>'reportFormat', 'xlsx')
FROM import_jobs WHERE status IN ('pending', 'running') OR report_status IN ('pending', 'running');
```

<!-- endmodule -->

## 离线包

在同架构的联网构建机执行 `pack`，使用已构建的应用镜像，可附加 `--api-image` 和 `--admin-image`。输出包含所选镜像、镜像 ID 与架构、部署文件、项目许可证和第三方声明。用独立可信渠道传递并比对 `SHA256SUMS.json` 的摘要，校验和本身不能证明发布者身份。将目录完整复制到目标机，先核实清单与工具，再执行以下导入与初始化步骤。

```bash
# 联网构建机
node scripts/deploy/manage.mjs pack /srv/verluma/release --state postgres --storage versitygw --split
# 目标机
cd /srv/verluma/release
# 已独立核对清单和 bin/node 摘要，目标机无 Node.js 时
export PATH="$PWD/bin:$PATH"
node --version
node scripts/deploy/manage.mjs load .
node scripts/deploy/manage.mjs init /srv/verluma/site
# 填写站点配置并核对域名与证书后执行
node scripts/deploy/manage.mjs install /srv/verluma/site
```

离线包保留选定组合，运行时核对本地镜像，不访问镜像仓库。`bin/node` 及许可来自同架构 API 镜像，需兼容的 glibc、libstdc++ 和 libatomic，目标发行版不兼容时请预置匹配的 Node.js 26。Docker、Compose、系统信任链和时钟同步由现场基础环境提供。另行用防火墙限制出站流量，核对浏览器和服务日志，测试无公网 DNS、外部身份源及模型不可达时的处理。

按所选服务在 `deploy/licenses/` 附带上游许可。当前对应 [PostgreSQL 18.7](https://github.com/postgres/postgres/blob/REL_18_7/COPYRIGHT)、[NGINX 1.27.5](https://github.com/nginx/nginx/blob/release-1.27.5/LICENSE)、[Hatchet v0.123.4](https://github.com/hatchet-dev/hatchet/blob/v0.123.4/LICENSE)、[Valkey 8.1.12](https://github.com/valkey-io/valkey/blob/8.1.12/COPYING) 和 [VersityGW v1.12.0](https://github.com/versity/versitygw/blob/v1.12.0/LICENSE)。更换镜像时同步核对版本、上游声明及镜像内其他组件的交付要求。

## 迁移与启动检查

`install` 和 `upgrade` 用新 API 镜像单独执行 `node apps/api/dist/migrate.js`，成功后才启动应用。Compose 已把 `DATABASE_MIGRATE_URL` 和 `DATABASE_APP_ROLE=verluma_app` 传给迁移任务。仅当 `NODE_ENV=production` 时，API 和 Worker 才会用 `DATABASE_URL` 在监听端口或接收任务前各检查一次迁移记录。不要给运行账号 DDL 权限，也不要用 `start` 发布新版本。

自行部署时让流水线等待迁移进程退出，只有退出码为 0 才继续。迁移任务的 `DATABASE_APP_ROLE` 填实际应用角色名，无需应用密码。若由 DBA 分配权限，可省略该变量，在迁移后、应用启动前执行以下授权。把示例中的角色换成实际角色。

```sql
GRANT USAGE ON SCHEMA drizzle TO verluma_app;
GRANT SELECT (name, hash) ON drizzle.__drizzle_migrations TO verluma_app;
```

| 启动或发布失败的原因 | 处理方法                                                                           |
| -------------------- | ---------------------------------------------------------------------------------- |
| 缺少迁移或找不到账本 | 核对连接目标与发布包，使用同一版镜像的独立迁移任务。自带升级中断时按下文恢复。     |
| 无权读取记录         | 核对授权与实际运行角色。不要改用 Owner 启动应用。                                  |
| 同名迁移校验和变化   | 取回原始 SQL，检查目标结构，在隔离副本验证增量迁移。不要覆盖旧账本或重放空库基线。 |

## 需要不中断服务时

本工具的 `upgrade` 会停机冷备。普通 [Compose 原地更新](https://docs.docker.com/reference/cli/docker/compose/up/)也可能先停旧容器，`--wait` 不能保证失败后旧版仍在线。需要持续服务时，使用支持并行实例和就绪检查的发布平台。

1. 在上一版库副本验证迁移、新旧版本读写和任务消费。确认在线备份、快照与 PITR 可用。同一环境串行发布，避免多个版本交叉切换。
2. 保留旧实例，先用新版镜像运行一次兼容旧版的扩展迁移。迁移失败就停止部署并核对已提交的变更与锁等待。不要自动回滚数据库。
3. 分开部署 API 和 Worker。先确认消费者能处理在途任务，再允许新版 API 投递新格式。等待新 API 的 `/readyz` 成功，用真实业务请求检查数据库读写，再切流、排空旧实例。仅在旧版仍兼容时切回旧版。
4. 待旧进程、在途任务和应用回退窗口都结束，另一个版本再清理旧列。需要撤销全部会话、切换状态存储或无法共存时，安排停机窗口。

使用 [Kamal Proxy](https://github.com/basecamp/kamal-proxy) 时将健康检查路径设为 `/readyz`。使用 Kubernetes 时，先等待独立 [Job](https://kubernetes.io/docs/concepts/workloads/controllers/job/) 成功，再更新 [Deployment](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)。单副本 API 可设置 `maxUnavailable: 0`、`maxSurge: 1`，预留额外实例容量。为 API 配置就绪探针 `/readyz` 和存活探针 `/healthz`。Worker 无 HTTP 端口，需单独验证引擎注册与实际任务。

## 备份、升级和回滚

先停止入口写入，等在途请求、预签名上传、任务和清理完成。保留上一版镜像、部署工具及对应配置。使用独立版本标签，禁止覆盖旧标签。下例使用本地存储和 Hatchet Lite。外部 S3 或外部 Hatchet 需先独立备份，在 `backup`、`upgrade` 后附 `--external-snapshot <快照编号>`。所有备份均含敏感配置，须加密保存在独立故障域。

```bash
node scripts/deploy/manage.mjs backup /srv/verluma/site /backup/v1
node scripts/deploy/manage.mjs start /srv/verluma/site
# 在副本演练并验证 PITR。联网升级只改 deploy.env 中的 API_IMAGE 和 ADMIN_IMAGE，使用新版本工具
node scripts/deploy/manage.mjs upgrade /srv/verluma/site /backup/pre-v2 --pitr-ready
node scripts/deploy/manage.mjs status /srv/verluma/site
# 回退时使用匹配旧版的工具和镜像，恢复到独立目录与全新卷
node scripts/deploy/manage.mjs restore /srv/verluma/restored /backup/pre-v2
# 完成外部快照、会话和权限核对后，使用恢复目录启动
node scripts/deploy/manage.mjs start /srv/verluma/restored
```

**单独备份文件密钥。** `backup` 不复制 `.env.secrets/`。使用文件凭证时，执行 `restore` 后、`start` 前，先在新实例目录恢复对应文件或重新挂载密钥，并核对运行账号的读取权限。直接填在环境文件中的密钥仍在备份内，请限制备份访问权限。

`backup` 停止全部服务，冷复制 PostgreSQL 完整数据目录、工作流配置及所选附加卷，保留属主与扩展属性，校验后保持停机。`upgrade` 先冷备，成功才用一次性所有者任务向前迁移，随后启动。冷备无法代替 PITR，需另行配置并演练 WAL 归档和快照。禁止直接跨 PostgreSQL 大版本、平台架构或文件系统恢复。

- **联网**。工具从 `installation.json` 的 `imageRefs` 取回各服务上次成功安装的镜像引用，按 `images` 核对本地 ID，写入备份的 `deploy.env`，站点保留目标标签。旧记录只有 `images` 时，已改动的引用从原项目容器核实。无法对应会在停机前拒绝备份，请保留原容器或先恢复原配置。其余参数、令牌、`runtime.env` 和证书按备份时的值保存，配置轮换请另行安排。
- **离线**。新发布包先 `load` 再 `upgrade`，恢复和启动均使用已经导入的旧发布包。冷备不包含镜像，恢复机应提前准备好原版全部镜像。
- **核对版本**。`status` 检查当前配置和本地镜像是否与安装记录相符，不拉取镜像。改完目标标签、尚未升级时报告不符属预期。`start` 仍拒绝更换镜像。`installation.json` 必须含有 `status: installed` 和有效的 `images`，缺失时使用原发布包核实安装状态和备份，切勿手填成功标记。

`install`、`upgrade` 和 `restore` 在写入目标卷前将安装记录原子更新为 `in-progress`。安装或升级中断时先用 `status`、`stop` 检查并保持停机。只有所有角色通过启动检查，或所有恢复卷都解包成功，才发布 `installed` 记录。中断后禁止手改标记、重复安装、直接启动或继续升级。新装中断可在独立新目录重新创建站点，保留失败现场。升级或恢复中断用上次完整备份和匹配版本恢复到另一组新卷。

`restore` 校验归档和镜像，生成新的 `PROJECT` 并恢复到新卷，不启动流量。不要把旧站点的 `deploy.env` 整份覆盖到恢复目录，否则会指回原卷。先核对外部快照与对象版本映射，在隔离环境按安全策略清理旧会话和凭据、复核撤权与任务状态，再执行 `start`。恢复后有新写入时应先对账及反向同步，不可直接覆盖。切换状态存储需要停写、迁移有效锁定和配额或等待相应窗口结束、使用新命名空间并强制重新登录。当前自动安装工具只接受新装，不自动转换存量状态或对象。

## 验证

在源码目录使用 `node scripts/deploy/verify.mjs --plan --state postgres --storage versitygw --split` 检查配置。删除 `--plan` 后会使用 OpenSSL、临时 HTTPS 反代和独立 Docker 项目启动真实服务，默认应用镜像标签为 `:ci`。外部 S3 测试通过独立 Silo 实例对照。

- `--browser` 需要 OpenSSL 和 Playwright Chromium。所有工程都在一次性 HTTPS 环境启用超级管理员两步验证，检查首次改密、TOTP、会话吊销、SSE 连接、私有对象防覆盖和下载、退出及第三方请求拦截。运维、部门、审批目录和导入导出按安装情况追加，审批和导出同时安装时还验证投票到文件生成。用 `pnpm deployment:check --plan` 查看当前工程的验收项。写入型验收会修改管理员凭据，只能在可销毁的隔离环境运行。
- `--offline` 测试导出、导入和离线运行。测试将应用、数据库、存储和引擎限制在 Docker 内部网络，只有临时反代另接浏览器入口。现场网络有自己的内网地址，正式安装不会自动封禁出站。`--recovery` 验证同版升级、停机、冷回滚到新卷、原版本内容和服务状态，外部 S3 场景同时冷备并恢复测试用的独立 Silo。演练不会替代生产 PITR 测试。
- `--recovery --faults` 在独立项目中用端口冲突中断安装和升级，用损坏的最后一份卷归档中断恢复，检查禁止误启动和重试。用完整备份恢复后，在临时副本注入迁移校验和错误，确认升级失败且未重启应用。端口冲突演练不与 `--offline` 同用。
- 现场仍需验证客户对象服务、目标 HTTPS 网络、账号权限、空缓存离线机、真实负载与灾难恢复。

联网跨版本演练需预先构建两套同模块、迁移历史连续的镜像。下例先装 v1，按生产步骤改标签升级到 v2，检查运行镜像和原数据，再从升级前冷备恢复到新卷并实际启动 v1。追加 `--faults` 可单独演练升级失败后从冷备恢复。两次均比对管理员 ID 和创建时间、对象版本、ETag 和下载内容。

```bash
node scripts/deploy/verify.mjs --state postgres --storage versitygw --recovery \
  --api-image verluma-api:v1 --admin-image verluma-admin:v1 \
  --upgrade-api-image verluma-api:v2 --upgrade-admin-image verluma-admin:v2
```

两个升级参数须同时传入，仅支持联网 `--recovery`。工具分别比较 API 和管理台镜像 ID。单次构建换标签只能验证标签切换和恢复校验。镜像 ID 不同也不能证明业务兼容，迁移内容、业务读写和在途任务由业务方另验。
