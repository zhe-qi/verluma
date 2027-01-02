---
name: initialize-verluma
description: 根据业务需求，在独立新副本和全新空库中初始化 Verluma。核对模块、共享依赖、数据库、前后端入口、保留回归与上游升级基线。存量工程不适用。
---

# 初始化新工程

先读[工程约定](../../../AGENTS.md#核心工程约定)、[模块边界](../../../AGENTS.md#模块边界)、[安全与迁移边界](../../../docs/security.md#数据库与迁移边界)和[验证约定](../../../AGENTS.md#验证)。用户可直接给出业务流程、格式和排除项，编程助手负责实际修改、集成和验证。产品中的 AI 助手是独立的可选模块。

## 固定输入和边界

1. 记录来源、提交、工作树状态、真实目标路径和是否全新空库。只从明确的干净上游提交导出跟踪文件到仓库外的新目录。解析父目录符号链接并排除源仓及子目录，独占创建目标，禁止覆盖已有路径。源仓有并行改动时用同一提交的独立干净克隆，不纳入未提交改动。不要复制本地配置、数据库、密钥、依赖、缓存和模型。发现业务数据、迁移账本或既有锁，停止空库流程，按[增量迁移](../safe-db-migration/SKILL.md)处理。
2. 在干净上游确认冻结安装及 `pnpm gen:check` 通过。阅读[生成的模块清单](../../../scripts/template/modules.gen.mjs)、[共享实现与测试前提](../../../scripts/template/modules.mjs)和[包依赖归属](../../../scripts/upgrade/upgrade-source.ts)中的 `optionalPackages`。根据需求逐项列出保留理由、排除项及待确认冲突。明确后将**可选模块 ID 的 JSON 数组**原样存到两仓之外的目标记录，纯核心是空数组。验收始终用该记录，不能从成品反推需求。
3. 核心保留用户、角色、认证、字典、参数、公告、收件箱、审计、概览、资源、公共 MCP 和各缺省实现。用 `moduleDependencies` 核对硬依赖，用实际业务判断可用性。可选模块如下。

| 需求 | 可选 ID 和条件 |
| --- | --- |
| 组织、业务审批 | `departments`、`approvals` 各自可选。按主管指派需要两者。企业目录登录与同步还需 `enterprise-identity` 和部门 |
| 文件任务 | `exports` 与 `imports` 共用入口，同时保留或移除。保留时至少一个引擎，CSV 为 `csv`，XLSX 为 `excelize`。知识库可独立使用引擎 |
| 业务助手、开放接入 | `ai` 和 `external` 任一保留共享查询和提案。二者都无时删除 proposals 表、契约、业务与安装绑定，保留核心端口和缺省实现。仅导出也不引入提案 |
| 知识库 | `context-engine` 可独立使用。只有和 `ai` 同时保留时才有个人记忆、步骤证据。无表格引擎时验证格式目录 |
| 其他 | `printing` 提供 PDF，`ops` 提供运维与回调管理，健康探针及公共基础设施仍保留 |

## 仅在副本实施

- 先核对候选路径与实际引用。对同一文件，`requiredModules(file)` 的所有条件均须成立，`anyOfModules(file)` 非空时还须满足任一消费者，包括绑定的来源。空集合不限制交付。文件归属、测试前提和 `testModulesForPath` 的选测用途不同。不要只按目录或关键词删除。保留 `*.absent.ts`、共享端口和生成注册表所需输入，删除空切片和空技能目录。检查隐藏文件，特别是引擎目录内的 .gitignore。
- 检查整行 `//`、`#`、SQL 的 `--` 和 Markdown 的 `<!-- -->` 标记。逐段处理 `module:ID` 到 `endmodule`，常驻模块如 notices 保留正文，移除源仓专用 `module:template` 和 `template:start` 至 `template:end` 内容，去掉配对标记。特别检查 `libs/db/src/sql/initial-guards.sql` 的企业表、上下文 SQL、容器、CI、环境样例、管理台消息、API 打包与部署检查。标记不配对须查明原因。
- 核对跨域回归。保留核心契约、OpenAPI、权限和数据范围测试。部门与审批组合保留公告审批、重试、撤权、部门防提权及其夹具，仅依赖导出的独立用例按条件取舍。混合文件中仍适用的断言逐条保留或拆出。禁止通过删失败用例、放宽超时或调整门禁通过验收。列明哪些混合套件只保留了部分用例及原因。
- 对照各包实际导入清理直接依赖与 catalog，注意 saxes、fflate 的多个消费者和核心 MCP 依赖。更新任务脚本、路径别名、构建自检及配置，单引擎只构建已安装引擎。拆出混合测试中仍适用的解析、重复提交、行号、脱敏和下载断言，并验证未安装格式不出现在目录里，直接请求被拒且不创建任务。先按原供应链策略更新 pnpm 锁，确认已移除相关传递依赖再去掉失效的信任例外，随后冻结安装。需要原生组件时构建真实资产。
- 区分完整源仓与应用。完整地图、发布目录、初始化验收、专用工具回归和文档站可留在上游。移出 `scripts/template`、`scripts/verify/initialization.mjs`、本 Skill、`apps/docs` 等源仓专用内容时，同步清理引用。保留适用的工具测试，移除依赖完整源仓的专项测试。检查测试夹具对可选源码、Skill、导航和完整上游清单的引用，改名回归按已装的每种引擎分别验证。没有作用域工具时让 CI 运行普通单测。保留开发、构建、验证、部署、`scripts/upgrade`、改名工具及其依赖。检查根脚本和指引无断链。知识库的历史解析器对照实验仅在上游运行。
- 仅限本次未使用的新副本，移出历史 `libs/db/migrations` 和回退表 `legacy-sessions{,.comments}.ts`，保留标准 session。按顺序执行 `pnpm gen`、`pnpm --filter @verluma/authz authz:sync`、`pnpm --filter @verluma/admin routes:generate`，文案变更时执行 `pnpm --filter @verluma/admin i18n:compile`。执行 `pnpm --filter @verluma/db db:baseline` 生成 init、custom 和 comment。核对枚举、RLS、触发器和豁免，不手改生成物、静态策略或既有迁移。遵守源仓授权边界，禁止为通过验证调整 TS、lint、格式化或 Knip 配置。
- 在干净上游用 [templateBaseline](../../../scripts/upgrade/verluma.ts) 传入上游绝对路径和已核对的目标数组。确认 sourceDirty 为 false 且 baselineCommit 与导出提交相同。用独占写入方式将返回对象以两空格缩进 JSON 和末尾换行保存为副本根目录的 `verluma.lock`。新工程初始化独立 Git，使用本地完整上游的 `VERLUMA_UPSTREAM` 检查 `pnpm verluma updates --json`，报告阻塞或可用修复。不要替用户采纳、提交或发布。

## 逐项验收

1. 在完整干净上游根目录执行只读核对 `node scripts/verify/initialization.mjs <副本绝对路径> <目标记录绝对路径>`。它核对未改名的初始工程，包括模块、绑定、路由与实际路径、数据库对象、直接依赖、锁文件和应保留的测试文件。文件存在不代表每条断言均已保留。差异按原需求修正并复验，不得修改目标记录迁就成品。自定义改名或新增业务在该检查之后单独进行。
2. 在副本执行 `pnpm gen:check`、`pnpm --filter @verluma/authz authz:validate`、`pnpm --filter @verluma/db db:check-migrations`、`pnpm --filter @verluma/db db:check-ddl`、`pnpm typecheck`、`pnpm arch`、`pnpm agent:check` 及 API 和管理台的 build。运行 `pnpm context` 和代表性 `pnpm verify apps/api/src/features/users/repo.ts --explain --json` 检查选测。通过计划不能替代执行。检查格式、lint、Knip，在保留工具回归的副本运行完整的 `pnpm test:tools --maxWorkers=1`，与数据库测试排队。
3. 串行运行 PGlite 回归，至少覆盖 `libs/db/src/db.test.ts`、授权、契约一致性、管理台缺省入口和本次保留模块。分别验证已安装、未安装和无权限行为。用独立数据目录与端口启动轻量 API，实读就绪、字典和参数，再停止本次进程。需要真实 Worker、PostgreSQL、浏览器或外部服务的场景另验，不自动调用付费服务。
4. 交付目标目录、基线、实际模块与共享项、结果检查、执行和跳过的测试、失败及修正、仍有的残留和验证边界。保持源仓无改动。
