# VersityGW 本地对象存储

生产默认使用已有 S3 端点。选择本地网关时，在[部署命令](../README.md)中加 `--storage versitygw`。这项选择和 Redis、PostgreSQL 状态后端、内网交付、Worker 角色彼此独立。开发轻量模式仍使用原生本地存储。新开发环境由 `pnpm setup` 在回环端口 9000 启动网关和初始化任务。

## 安装和运行

- 核对 Linux 目标架构和镜像摘要。当前固定 [VersityGW v1.12.0](https://github.com/versity/versitygw/releases/tag/v1.12.0)，上游使用 Apache-2.0。升级时保留上一版镜像，对隔离副本重新验证。
- 仅用于一台主机、一个网关写本地 POSIX 文件系统。数据卷 `versitydata` 内的 `/store/objects` 和 `/store/versions` 平级，单独的 `versityiam` 保存管理数据。两个目录需支持 [xattr 和版本信息](https://github.com/versity/versitygw/wiki/POSIX-versioning)。禁止把旧 MinIO/Silo 卷直接挂给它。禁止从宿主文件系统写入或删除对象。
- 首次新装由部署工具显式运行 `storage-provision`，仅接受两个空卷，写入不同用途的卷标和同一安装标识。后续 `storage-prepare` 以 UID/GID 10001 核对挂载、卷标、权限和可写性。找不到卷时先核对安装目录和 Docker 项目名，禁止重新初始化。恢复需保留原 `VGW_VOLUME_ID`。
- 网关启用 `--fsync`，关闭请求日志，管理端口只监听容器的回环地址。`storage-user` 借用这个网络空间创建普通用户，`storage-init` 通过内部 S3 端点设置私有桶、版本管理、CORS 和[桶策略](https://github.com/versity/versitygw/wiki/Bucket-Policies)，并用应用账号实际写入、回读和回收临时版本。该操作会覆盖指定桶的策略和 CORS，只允许使用本项目专用桶。重复执行不会重置已存在的用户密钥。
- 运行应用仅配置 `S3_*`。网关和一次性管理任务独占 `VGW_ROOT_ACCESS_KEY`、`VGW_ROOT_SECRET_KEY`。应用账号可以列举专用桶版本和读写、回收六类业务前缀。不要授予建桶、管理用户或修改策略的权限。旧头像前缀保留迁移能力，业务仍拒绝自定义头像直传，待可信服务端转码上线后再开启。
- 使用浏览器、API 和 Worker 都可解析并信任的 HTTPS 域名，`S3_FORCE_PATH_STYLE=true`。存储域名代理到宿主机 `127.0.0.1:19000`，按需调整 `VGW_HOST_PORT`。只向管理台的精确 `ADMIN_ORIGIN` 开放跨域。保留 Host、原始路径、查询串、Content-Length、If-None-Match、x-amz-checksum-sha256 和 OPTIONS 预检。保留 ETag 响应头，反代日志隐藏查询串。文件完整性用 SHA-256，ETag 只用于识别版本。
- 每日执行 `node scripts/deploy/manage.mjs status <安装目录>`，核对网关健康及块空间和 inode 余量，低于 20% 预警，低于 10% 检查失败。动态分配 inode 的文件系统可能不提供总量，须另看宿主指标。同步记录 5xx 比例、写入延迟、`storage_delete_queue` 积压和最近一次可用备份时间。监控告警由现场系统接收。
- 507 时暂停上传和大文件任务，检查两个卷。测试中 32 MiB tmpfs 上存在一个 20 MiB 对象时，网关可能无力创建删除标记。应用仅在明确要求清除全部版本且只存在一个不可变版本时尝试按版本删除。多版本或权限错误保留失败供队列重试。必要时先扩容，再经业务接口清理，禁止用通用生命周期策略删除仍受引用的历史版本。

<!-- module:exports -->

## 分段上传回收

文件任务的运行账号只需在 `imports/` 和 `exports/` 下中止分段上传。初始化脚本用该账号实际创建并中止一次上传。外部存储也须核验 `s3:AbortMultipartUpload`，不要为运行账号开放全桶的 `s3:ListBucketMultipartUploads`。这个动作没有 [S3 前缀条件键](https://docs.aws.amazon.com/service-authorization/latest/reference/list_s3.html)，VersityGW v1.12.0 也拒绝带 `s3:prefix` 的分段列举策略。

进程可能在创建上传后、记录上传标识前退出。支持生命周期的外部存储应在保留现有规则的前提下，按两个前缀分别配置 `AbortIncompleteMultipartUpload`。保留天数必须覆盖最长合法上传、恢复和安全余量，只回收未完成的分段。

VersityGW v1.12.0 的桶生命周期接口返回 501，须另设定时维护任务。使用与运行服务隔离的账号列举本项目专用桶内未完成的上传，逐页核对对象键和上传标识。只处理上述两个前缀中超过保留期且确认没有在途任务引用的分段，逐个按原标识中止并记录回收结果。无法判断引用关系时告警并保留分段。监测最老未完成分段的年龄、占用量和中止失败数，禁止直接删除网关目录。

<!-- endmodule -->

## 冷备份与恢复

停止业务写入和任务投递，等待在途作业和已签发上传链接过期。优先使用整套部署工具的 `backup` 和 `restore`，将数据库、工作流、配置、密钥、对象、历史版本和 IAM 放在同一恢复点。备份含敏感数据，使用受限目录并加密保存到独立故障域。恢复后核对已登记的版本、大小、摘要和下载权限，再开放流量。

只演练对象卷时，使用与部署相同的 Compose 项目、环境和组合，先停网关。以下 `compose` 表示对应的 `docker compose -p ... --env-file ... -f ...` 命令。仅从可信且校验通过的归档恢复。

```sh
umask 077
set -C
compose run --rm --no-deps -T storage-backup > storage.tar
# 切换至独立恢复项目。保留原安装标识，目标两个卷必须为空。
compose run --rm --no-deps -T storage-restore < storage.tar
compose up -d --wait versitygw
```

## 跨端点迁移和回切

适用专用桶。源端需能以版本 API 列举和读取对象，目标必须是空的、已启用版本管理的私有桶。旧 MinIO/Silo 继续通过原端点读取，旧开发配置可显式执行 `docker compose up -d --wait minio`。新网关放在独立项目和不同端口。业务表中的对象键保持不变，数据库切换只更新版本和 ETag。导出文件通过资源 ID 引用，日志归档等独立对象也随整桶复制。

1. 在受限环境分别提供 `SOURCE_S3_ENDPOINT`、`SOURCE_S3_BUCKET`、`SOURCE_S3_ACCESS_KEY_ID`、`SOURCE_S3_SECRET_ACCESS_KEY`，目标用 `TARGET_S3_` 同名后缀。可选 `REGION` 和 `FORCE_PATH_STYLE`。源身份只读历史版本，目标迁移身份另需查询桶版本配置、写入和创建删除标记。外部地址用 HTTPS。目标禁止其他写入。先备份业务库并确认 PITR。确认摘要绑定源和私有快照版本，须先核对并结束全部在途导入任务（含等待确认、重试和生成报告），再切换对象存储。
2. 在有依赖的源码目录运行下列命令。离线可在 API 镜像中将离线包中的 `deploy/storage` 只读挂至 `/app/scripts/deploy/storage`，挂载另一个私有目录放清单。命令从 `/app` 执行。切勿把迁移凭据注入运行服务。

```sh
node scripts/deploy/storage/migrate.mjs copy --manifest /work/transfer.jsonl
# 冻结两端，停 Worker 并等待上传链接过期，再补新增版本和删除标记。
node scripts/deploy/storage/migrate.mjs copy --manifest /work/transfer.jsonl
node scripts/deploy/storage/migrate.mjs verify --manifest /work/transfer.jsonl
# 以下独立任务额外注入 DATABASE_MIGRATE_URL。
node scripts/deploy/storage/migrate.mjs apply --manifest /work/transfer.jsonl --frozen
```

3. 核对结果中的版本数、有效资源、导入源和待删除记录数。保留清单和 `.refs` 原引用。向新部署的所有角色切换相同的 S3 配置，验证上传、确认、下载、历史版本、导入导出和队列时，先在副本演练。切换预设时使用独立新环境，禁止手改现存部署记录绕过校验。
4. **尚未开放写入**时，保持原始 SOURCE/TARGET 和清单，执行 `node scripts/deploy/storage/migrate.mjs rollback --manifest /work/transfer.jsonl --frozen` 后再恢复原配置。目标新增了版本或业务引用已变更时，直接回切会被拒绝。**开放写入后**应再次冻结，从现用桶反向复制到旧服务的全新版本桶，用另一份清单执行相同步骤，核对新增和删除记录。不要覆盖旧快照。

**对象历史与删除标记**。S3 SDK 会把普通版本和删除标记放在不同数组里。同一时间戳内若只有最新版本与另一类记录重叠，工具用 `IsLatest` 判定先后。若旧对象和旧删除标记时间戳相同，工具在复制前用 `ListObjectVersions` 的 `MaxKeys=1`、`KeyMarker` 和 `VersionIdMarker` 逐页还原该键的历史。网关忽略分页、游标缺失、版本集合变化或最新版本不唯一时会拒绝迁移。不得跳过该检查或手改时间戳，否则移除最新版本后可能重新暴露历史对象。`verify`、引用切换和回退还会逐键核对源与目标的版本顺序。存在大量同时间戳记录时，为逐版本请求预留时间。

每个已确认版本都会同步写清单。续传前重新盘点，发现目标未登记版本、源历史被永久清理或摘要不一致就中止。进程被强杀时先确认旧进程已退出，再检查同名 `.lock` 空目录与最后一行。无法证明一致时，换空桶和新清单重做。首版单对象上限 256 MiB，清单和引用在内存对账，未迁移对象锁、标签、独立生命周期规则或自定义业务表。百万对象、保留策略和跨租户变更需另验。数据库操作在行级安全会过滤记录时拒绝执行。

## 隔离验证

从仓库根目录执行。仅使用临时项目、动态回环端口和独立卷。默认同时验证 Silo 和 VersityGW 的预签名、错误摘要、匿名访问、版本删除、签名过期和同链接并发。浏览器需事先安装项目匹配的 Chromium。

```sh
pnpm storage:check --browser --full --migration
pnpm storage:check --disk-only
# 仅在有足够容量的隔离机器上运行
pnpm storage:check --prefill 1000000 --hours 24
```

`--full` 在 1 CPU、512 MiB 限制下写入并读取 340 个文件共 720 MiB，输出毫秒分位数，注入中断与强杀，再验证原卷重启、xattr 冷备份、新卷恢复和独立 tmpfs 写满。`--migration` 加载 PostgreSQL 18 的项目迁移，验证双向复制、增量、引用切换与回滚、真实资源确认与下载授权、迟到上传的清理、删除审计和归档回读。等时间戳回归覆盖分页和拒绝路径，并在实际迁移后删除最新版本，确认默认读取仍返回 404，指定旧版仍可读取。`--prefill` 每对象 1 KiB，另计目录、版本与备份占用。`--hours` 循环上传、读取和回收 1 MiB 附件，仅覆盖对象存储负载。上线前仍需在客户 Linux 磁盘、TLS 和真实网络复跑，并单独验收 ERP 混合负载和灾备。
