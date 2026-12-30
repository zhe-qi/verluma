# 在 Verluma 中开发和验证功能

## 按任务选择入口

假设你接到一个需求，要给用户列表加一个筛选条件。先看这个功能现有的页面、接口和测试，再决定改哪些文件。自己开发和让助手写代码，都可以从同一条命令开始。

```bash
pnpm context users --json
```

先找管理台页面、路由、契约和 API 实现，再看权限与同目录测试。`extraTests` 会列出本项目已安装的跨模块回归用例。比如修改用户查询时，还要核对列表总数和数据范围。

不确定领域名时，运行 `pnpm context` 列出当前项目的领域。查询也接受分组路径和路由键。结果来自本地源码，`guides`、`skills` 和 `versions` 分别指向开发说明、任务指南和本机版本。`dependencies` 只列模块清单声明的硬依赖。要找其他模块对这段代码的调用，请再查符号引用。

如果要改给用户分配角色的规则，可以先查单个操作，再把准备改的文件交给验证计划。

```bash
pnpm context users --operation assignRoles --json
pnpm verify apps/api/src/features/users/service.ts --explain --json
```

在 `operation` 中，从 `admin.users.assignRoles` 的权限、二次验证和审计查到路由与服务函数 `assignUserRoles`。管理端走 `rpc` 中的 POST 地址，`contractRoute` 的 PATCH 描述不会自动开放 REST 接口。遇到同名操作要带作用域，例如 `pnpm context params --operation public.list --json`。

只有指定操作时才查询本地 TypeScript MCP。`directCalls` 保留当前项目内直接调用服务函数的位置，例如角色服务测试。回调、间接调用和另一个入口独立实现的同一规则仍需单独核对。`frontendTextHints` 也可能命中缓存键或测试桩。`partial` 表示定位不完整，`unsupported` 提示从模块贡献等其他入口查起。领域测试和这些线索都不能代替 `verify` 的实际计划。

从 `operation.declaredErrors` 查契约声明的错误码和映射状态，包含通用错误。声明不保证一定触发。`schemaHints` 列出输入输出的导出名、顶层字段和必填项，无法展开时字段为 `null`。`sourceHints` 带文件、行号和源码片段，只跟随同文件可确认的直接调用。共享辅助函数中可能有其他分支，缺少线索时仍须核对实现。

### 导出应用清单

在项目根目录运行 `pnpm context --manifest --json`。命令向标准输出写入一份 JSON，适合 CLI、编辑器或 AI 建立索引。普通领域查询仍只读源码。全量导出只在调用时检查注册表、加载本工程的声明式契约，不启动 API、执行服务或逐操作查询 MCP。

先检查 `schemaVersion`（当前为 `1`）和 `status`。成功解析为 `resolved`。注册表漂移、契约加载失败或部分线索解析失败时，命令输出 `partial` 并以 1 退出。检查 `issues` 和 `driftedFiles`，契约或路由注册表过期时 `operations` 为 `null`。非法模块声明会直接报错。命令不会修复文件。

- `modules` 按依赖顺序列出生效的模块清单，包括 HTTP 插件。硬依赖也可能指向没有清单的普通切片，可按 `domains[].id` 查找。`optional` 表示清单自身声明了交付范围。
- `operations[].id` 包含作用域、路由键和操作名。`access`、`audit`、`declaredErrors` 来自契约。`permissions` 列出权限点和写入标记。`pages` 只列已装配的 AI 导航页面，普通页面和测试路径见领域条目。
- `schemaHints` 只投影顶层字段。`domains[].stateTransitions` 保留已解析的状态表和仓储写入位置，省略谓词原文。`sideEffects.source` 只列服务文件中的仓储、审计、事务、事件和提交后回调位置。实际副作用为 `unknown`，不能将整个领域的线索归给某个操作。
- `limits.hints` 标明线索字段。空数组只表示扫描范围内无命中，`null` 表示未知或未接入。需要调用链时按 `domain` 和 `scope.name` 运行单操作查询。

### 声明模块入口

在 [ModuleManifest](../apps/api/src/shared/module-manifest.ts) 的 `registry` 中用静态字面量声明生成需求。管理台绑定 `admin:preview` 对应 `apps/admin/src/app/modules/preview`，契约绑定 `contract:document-audit` 对应 `libs/contract/src/extensions/document-audit`。每个入口提供同名的 `.installed.ts` 和 `.absent.ts`，调用方只导入 `.gen.ts`。

例如在模块清单中声明 `registry: { bindings: ['admin:preview', 'contract:document-audit'] }`。绑定实现随声明它的模块文件交付，无需再写入 `files`。缺省实现随核心保留。依赖不齐或模块裁剪后，生成入口只导出缺省实现。彻底移除入口时同步移除声明和两份实现，运行 `pnpm gen` 清理旧产物，再运行 `pnpm gen:check`。

只有共享 Schema、通过独立 HTTP 插件提供服务的切片可声明 `schemaOnly: true`，同时声明非空的 `contributes.httpPlugins`，不提供作用域文件或 `router.ts`。`assetDirectories` 列出切片下的一级资源目录，仍须遵守模板交付白名单。`adminFeature` 指向共用的管理台目录。`provider` 只用于承载 AI 或外部查询聚合入口，每种只能有一个生效提供方。

### 核对状态跃迁

运行 `pnpm context --transitions`，按已安装的领域生成 Markdown。也可以用 `pnpm context resources --transitions --json` 只读资源上传规则。两种输出都从契约枚举和 `logic.ts` 的跃迁表派生，不执行后端代码。遇到缺失状态、动态值或无法确认的写入条件时，专用命令会输出 `partial` 的原因并以非零状态退出。

普通领域查询的 `stateTransitions.rows` 按起点列出表内允许和禁止到达的状态。`writes` 只列出已接入的条件写入。操作查询用 TypeScript MCP 核对仓储声明后，在 `operation.transitionHints` 标出调用位置、旧状态谓词和目标状态。空数组表示没有找到已接入的直接写入，定位不完整时为 `null`。还要核对权限、审批、幂等分支和并发下的实际结果。

<!-- module:exports -->

例如 `pnpm context exports --operation cancel --json`。取消走独立的终止谓词（`basis: "predicate"`），不能拿 Worker 的失败回写表判断取消资格。已取消的任务还可能提前返回。

<!-- endmodule -->

<!-- module:notices -->

例如运行 `pnpm context notices --operation publish --json`。契约声明了 `STATE_TRANSITION_CONFLICT`（409）和 `UNPROCESSABLE_ENTITY`（422）。沿 `guard` 找到草稿检查，再从 `afterCommit` 和 `event` 查到清理未读缓存和可选的公告推送。提交后实际顺序用下文的公告题验证。

修改发布错误时，运行 `pnpm test apps/api/src/features/notices/publish-errors.test.ts`。试点逐一触发无效输入、公告不存在、状态冲突和受众为空，核对 HTTP 状态、错误码与 oRPC 的 `defined`。删除过程副本上的对应声明后，原状态和错误码仍可能正确，但 `defined` 必须变为 `false`。服务返回的通用 `AppError` 无法枚举所有分支，新增错误路径时要补充真实请求。

<!-- endmodule -->

| 现在要做什么             | 先读哪份指南                                                       |
| ------------------------ | ------------------------------------------------------------------ |
| 添加字段、筛选或批量操作 | [扩展已有业务](../.agents/skills/extend-existing-feature/SKILL.md) |
| 接入可选模块             | [模块接入](../.agents/skills/add-optional-module/SKILL.md)         |
| 排查请求或后台任务失败   | [运行时排障](../.agents/skills/debug-runtime/SKILL.md)             |
| 验证事务、权限或并发     | [服务回归测试](../.agents/skills/write-service-test/SKILL.md)      |
| 分析查询次数和执行计划   | [查询优化](../.agents/skills/optimize-query/SKILL.md)              |

## 选择操作和范围

从契约和入口确定操作，列表和总数共用 `resolveDataScope(actor, action)` 产生的计划，详情和修改分别传实际操作给 `assertDataScopeAccess(actor, action, target)`。关联查询和导出等要求多项权限时，对每项做 Cedar 校验，再传操作数组取交集。禁止按用户合并、使用权限等级替代部门集合，或把 `NONE` 当作本人。参见[按操作授权与切换](security.md#按操作授权与切换)。

修改归属在同一事务检查原记录和目标部门，锁内重读角色授权，审计采用实际操作者。补充读广写窄、读窄写广、空集、撤权和无部门模块的用例，核对后台与 AI 的结果。

## 后端写入与中断

- 状态跃迁、库存和金额更新用旧状态作条件，检查 `RETURNING` 的结果。零行按业务语义处理冲突，缺失记录不得伪造 ID 或时间。
- 事务内只执行数据库操作，通知、入队和缓存失效放在提交后。不要跨并发 Fiber 共享 `CurrentTx`。
- HTTP 和 Worker 边界透传完整 Context 与 AbortSignal。两阶段领取和清理回写放在同一中断掩码内，失败回写与补偿删除用 `Effect.uninterruptible`。
- 外部 SDK 保留真实调用的窄测试。认证负例同时检查精确状态码和持久化副作用。

### 哪些错误会自动拦截

- 生产 API 使用 `Effect.ignore` 或 `Effect.ignoreCause`，在本行或上一行用注释写明「忽略原因：…」。检查只能确认说明存在，仍要核对异常是否需要恢复或上报。
- 真实 Redis 服务与 S3 对象读写在执行时检查 `CurrentTx`。`cachedJson` 在事务内直接回源。测试缓存命中与失效用独立提交的夹具，回滚事务仅验证事务内行为。直接使用原始客户端和其他 SDK 时，须单独验证外发时机。
- 导入、导出用 `withJobClaim` 保护领取和回写，只有传给 `run` 的业务段恢复中断。任务表名以 `Jobs` 结尾的 Drizzle 更新要限定旧状态并返回行。必须成功的状态回写用 `requireJobTransition` 区分任务消失和写入冲突，允许重复投递的领取操作可显式跳过。裸 SQL、封装函数和受影响行的业务含义要用并发测试核对。
- 审批锁、幂等键和流程端口用 `tupleKey` 编码文本分量。变更存量键格式前核对旧数据和升级期间的兼容性。
- `agent:check` 检查存储、Redis、Hatchet 和 AI 适配器是否保留对应测试文件。真实调用、取消、拒绝后的持久化结果及查询次数由具体测试断言，新增业务须覆盖自己的行为。

如果任务标识和操作名都可能带冒号，直接拼接会让不同操作共用一个幂等键。用 `tupleKey` 保留各分量的边界。

```ts api
import { tupleKey } from '#shared/tuple-key'

export function jobKey(jobId: string, operation: string) {
  return tupleKey(jobId, operation)
}
```

## 改完代码后怎么验证

局部间距、颜色或静态文案微调先复核差异。普通改动优先跑定向测试或文件级 lint，已通过的检查无需为提交重复执行。普通管理台源码可用 `pnpm verify --changed --quick`，保留类型、lint 和原有单测选测，跳过浏览器和端到端测试。指定基线、删除、修改测试文件或混入管理台源码以外的文件时自动恢复常规计划。

跨模块、关键交互、认证、权限、数据写入或影响不明时，预览并执行常规计划。工作区夹有其他任务时，显式传入本次全部文件和生成物。删除文件需要用 `--changed`。默认比较 HEAD 与当前工作树，包括暂存、未暂存和未被 Git 忽略的新文件。计划只读，实际运行遇到第一项失败就停止。

```bash
pnpm verify --changed --plan
pnpm verify --changed
```

想检查整个分支时，用 `pnpm verify --changed --base origin/main --plan` 切换比较起点。还没初始化 Git 的项目可以用 `pnpm verify apps/api/src/features/users/logic.ts` 直接指定文件。多个路径可以一起传，系统会合并各自的检查。例如同时改了用户查询和运行时健康检查，两边的用例都会保留。

### 定位跨文件架构违规

`pnpm arch` 用 [dependency-cruiser](https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md) 解析 API、管理台和工作区库的生产源码。Oxlint 继续检查直接导入和调用。修改公共模块也可能改变其他切片的依赖，因此定向验证仍分析整张图。CI、全量验证和模板装配共用 `check:static` 中的 `check:arch`。

先看规则名和最短示例路径。例如 `logic.ts → proposal.ts → repo.ts`，如果第一步只想读取权限常量，就把常量放在所属切片的纯逻辑模块，让调用方和执行适配器共用它。仅需类型时用 `import type` 或 `export type`。Node 擦除 `import { type T }` 中的类型后仍会加载目标模块，管理台的 Vite 则会移除整个导入。检查按两种运行方式分别建图，跨工作区的依赖方向由 Oxlint 约束。

| 规则                                     | 检查范围与处理方式                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `logic-no-io`                            | API 的 `logic.ts` 和 `ai.logic.ts` 不得沿运行时依赖到达数据库、基础设施、服务、仓储、路由或任务等。改为接收普通数据。 |
| `repo-no-effects`                        | 仓储不得通过辅助模块加载服务、路由、鉴权或其他基础设施。到达数据库端口或生成的数据范围策略入口时停止沿该路径追踪。    |
| `private-repo`、`shared-no-feature-io`   | 限制解析后的直接依赖，包括转发。仓储仅供本切片使用。共享模块不直接加载切片的仓储、服务、路由和任务。                  |
| `router-no-storage`、`service-no-router` | 路由不直接使用仓储和数据库。服务不能反向依赖路由。服务可获取 `DbService` 管理事务，也可经仓储访问数据库。             |
| `no-static-cycle`                        | 阻断同步加载循环，生成入口同样检查。含动态导入的循环需复核加载时机，特别是顶层等待。                                  |
| `no-unresolved`                          | 检查运行时依赖解析。先核对包的 imports、exports 和路径大小写，再检查安装与生成物。                                    |

默认按规则、源文件和第一跳分组。`pnpm arch --json` 输出全部 `findings`，每条含 `rule`、`path` 和 `advice`。可达性检查为每对起点和目标保留一条路径，修复后重新检查其余路径。退出码 0 表示通过，1 表示违规，2 表示检查未完成。

保留字面量 `import()`，不推断运行时拼接的模块名、函数实际执行分支或第三方包内部依赖。模块只要在加载时引入副作用层，即使只使用其中的常量也会报告。仅凭公共函数使用了 `node:path`、Effect 的纯工具或其他切片的纯计算，不能判定它有副作用。新增阻断条件时先补合法反例。类型解析由 TypeScript 检查。变更[规则和报告](../scripts/verify/arch.ts)后用 `pnpm test scripts/verify/arch.test.mjs` 运行隔离工程正反例。

### 复核新增的规则豁免

`pnpm verify --changed --plan --json` 的 `debt` 比较当前文件和 Git 基线中的真实注释。范围随显式路径或 `--changed` 变化。报告识别 TypeScript 忽略指令、ESLint 和 Oxlint 禁用指令、格式化忽略指令。它不改变验证退出码。

- 先看 `added` 的路径、行号、规则和 `hasReason`，以及丢失说明的 `reasonLost`。优先消除豁免，确需保留时缩小范围，在 lint 指令的 `--` 后说明原因。
- `existing` 和 `existingWithoutReason` 只统计本次范围内的存量。`removed` 和 `reasonAdded` 分别记录移除和补充说明。按规则逐条比较，行号只用于定位。同一文件内同一规则数量未变时，仍需人工核对用途是否变化。
- 测试文件中附说明的 `@ts-expect-error` 单列在 `negativeTests`，需用类型检查确认拒绝原因。没有适用文件时 `debt` 为 `null`，无法读取基线时 `base` 为 `null`，另查 `skipped` 中未能比较的文件。

### 确认生成物和验证范围

随业务源码更新的已知注册表和路由树保留静态检查，按源码选测。`--explain --json` 用 `generatedWithSource` 标记这些产物，显示合并范围。单独改生成物、删除文件或改动共享代码仍可能触发全量单测。本地验证不自动构建临时工程。若计划包含浏览器测试，先[安装 Chromium](testing.md#browser-mode-视觉回归)。需要完整本地检查时运行 `pnpm check:ci`。

### 想知道为什么选了这些测试

```bash
pnpm verify apps/api/src/features/users/repo.ts --explain --json
```

`--explain` 只做规划。打开 `explanations`，按文件查看领域、单测范围、端到端用例和复跑命令。改了多个文件时，最终会执行合并后的 `steps`。

- 看见意料之外的全量单测时，先查 `fallbackPaths`。这里列出缺少定向覆盖的文件。
- 看见额外的用例时，查 `extraTests`。如果预期的用例没有出现，查 `unavailableTests` 里是否有已移除的模块或改过名的文件。`notes` 提醒哪些内容还没验证。
- 在模板仓里，`delivery` 说明文件随哪些模块交付、测试依赖哪些夹具，以及生成项目时是否改写内容。派生工程里的这个字段为 `null`。

### 检查失败后怎么复跑

```bash
pnpm verify --changed --json > /tmp/verify.json
```

加 `--json` 后，标准输出只写报告，子进程日志仍从标准错误输出。读报告时先看失败位置，再判断哪些测试实际运行过。

1. **找到失败步骤。** `failedStep` 是从零开始的下标，对应 `steps` 中的命令。若连计划都没生成，查看 `phase`。`executions` 按顺序给出退出码、信号和耗时。`cache` 只记录本次静态检查明确报告的缓存情况。
2. **看失败文件。** 根单测的 `unitResults.failedFiles` 包括加载失败的文件。即使失败断言数为零，文件也可能根本没有加载成功。`unitResults` 为 `null` 表示没有根单测报告。浏览器、Playwright 和模板测试分别看自己的输出。
3. **核对未执行的用例。** `skipped` 和 `skippedFiles` 记录跳过项，`todo` 和 `todoFiles` 记录尚待实现的用例。`environmentHints` 只列源码里的[测试服务变量](testing.md#可选的真实服务)，具体跳过原因仍需查看日志。
4. **先复现，再跑原计划。** `rerun` 有值时，可以按其中的参数数组执行复跑命令。修复后再完整运行一次原计划，把前次失败后没跑到的步骤补齐。

### 改了开发脚本或文档

- `pnpm verify --scripts --json` 单独检查 TypeScript 脚本，也可以把 `--scripts` 加到现有验证命令中。它在临时目录建立项目，检查 `scripts/**/*.ts` 和存在时的 `apps/api/dev/experiments/**/*.ts`。JavaScript 文件本身不做类型检查。`verify-database.ts` 需要放在派生工程的数据库包中执行，因此单独排除。
- `pnpm agent:check` 检查本地链接和章节、组件示例、关键依赖版本、日志查询、结构化搜索、选测、切片预览，以及 MCP 跨文件诊断和重命名预览。pnpm 12 会直接转发参数，测试路径紧跟 `pnpm test` 即可。
- `pnpm context --toolchain --json` 列出本机 Node、pnpm、安装包版本和锁文件摘要，按精确版本核对信任例外。来源只显示主机名。发布者身份和线上镜像版本需要另行核实。
- TypeScript MCP 能刷新同一项目中已打开的依赖。无参诊断只汇总当前连接打开过且仍存在的文件。未打开或读取失败的文件不会因此得到验证，最终以编译结果为准。

本指南和 `agent-check` 列出的核心 Skill（含已安装的 AI 扩展指南）中，TypeScript 围栏须注明示例类别。用 `node scripts/agent/check.ts --guides-only` 可单独复查指南，错误会指向原文行列。

- `ts api` 和 `ts admin` 是独立模块，分别在 `apps/api/src` 和 `apps/admin/src` 下用项目配置检查语法和类型。写全导入，直接使用真实契约和函数。检查不会执行示例。
- `ts fragment` 用于依赖外部上下文的片段，只检查语法。请说明省略了哪些上下文。
- `ts pseudo` 用于伪代码，跳过编译。语言标记 `ts` 也可写作 `typescript`。含 JSX 时使用 `tsx admin` 或 `tsx fragment`。

<!-- template:start -->

维护文档站时，`pnpm agent:check` 还会核对站内指南指向的本地页面和章节。请再按照[文档站说明](../apps/docs/README.md)进入独立工作区，构建站点并检查类型。

<!-- template:end -->

## 核对测试是否漏选

如果你改了用户服务，想确认跨领域回归有没有入选，可以把验证计划与 Vitest 发现的依赖做一次对照。先运行第一条命令看现状，再用第二条命令真正执行测试并记录依赖，最后重跑第一条。

```bash
pnpm verify apps/api/src/features/users/service.ts --compare-tests --json
pnpm test --experimental.recordDependencies apps/api/src/features/roles/service.test.ts
```

`comparison.planned` 是计划中的根单测文件数。`static` 来自源码引用，`recorded` 来自本机的 Vitest 运行记录。若计划没有根单测，`comparison` 为 `null`。浏览器、端到端和模板检查另见 `steps`。

先查 `comparison.direct.imports`，按文件和行号核对哪些测试直接导入了变更文件的值。`outsidePlan` 和 `outsidePrPlan` 分别列出本地和模板 PR 漏选的候选文件。派生工程没有模板规划器，PR 字段为 `null`。遇到 `unparsed` 或 `unresolved` 时，先排查语法和路径。检查不追踪类型导入、动态加载或传递依赖，也不自动扩选。确认断言能捕获回归后，再在 [选测规则](../scripts/verify/test-impact.ts) 中补上关联。

对于 `static` 和 `recorded`，先看 `unconditional`。这些文件在用一个不存在的路径试探时也会被选中，常见原因是还没有依赖记录，或上次运行失败。比较时已将它们排除。若这个数等于 `discovered`，这一组还没有可用的比较依据。`comparableInPlan` 是计划中真正参与比较的文件数。

然后查 `outsidePlan`，这些是依赖分析找到、计划却没选中的文件。`onlyInPlan` 则是计划选中、依赖分析没找到的文件。打开相关用例，看它们是否真的断言了这次改动的行为。共享注册表、过期缓存和没有执行过的条件分支都可能影响结果。即使两个列表都为空，仍要运行测试。

## 脚手架：`pnpm slice`

以销售模块下的「订单备注」为例。先预览要写入的路径，确认名称和分组后再去掉 `--dry-run`。

```bash
pnpm slice order-note --group sales --label "订单备注" --wire --dry-run
pnpm slice order-note --group sales --label "订单备注" --wire
pnpm context sales/order-note --json
```

生成结果包含契约、`logic.ts`、`service.ts`、`router.ts`、属性测试和切片 README。`--wire` 同步权限、注册表与 `cedar.schema.json`。第三条命令能查到新接口和权限时，就可以继续补业务逻辑。

脚手架生成的是纯规则示例。若需要数据库增删改查，参考 `params`、`roles` 或 `users`。遇到同名文件会停止写入。使用 `--force` 之前，先查看已有文件里的业务改动。

## 新增管理台页面与业务能力

- 按[管理台页面指南](../.agents/skills/admin-crud-page/SKILL.md)接入路由、权限、预取、加载骨架和双语文案。
- 扩展管理台助手时，按 [AI 能力接入指南](../.agents/skills/extend-ai-capability/SKILL.md)在业务切片的 `ai.ts` 声明能力。运行 `pnpm gen` 后用 `pnpm gen:check` 校验注册表，再核对工具权限、数据范围、审批和页面上下文。

## 宽事件日志：`pnpm logs`

先用 `pnpm dev status --json` 确认当前工作区会话和端口。需要后台运行时用 `pnpm dev up`，已有会话用 `pnpm dev attach`。在 `pnpm dev` 中按 Enter 进入请求详情，用 Tab 查看经过筛选的 JSON 和 OTel 调用链。同一业务标识可能对应多个请求，核对 `requestId` 后再定位子 Span。

开发环境把一次请求或后台任务的关键信息集中写成一条宽事件，默认保存在 `.logs/dev.ndjson`。用户报错时，从响应里找到 `traceId`，用第一条命令查看该次请求。没有具体请求编号时，可以按告警、状态码、任务名或耗时查找。

```bash
pnpm dev errors --since 5m --json
pnpm dev inspect <requestId>
pnpm dev trace <traceId>
pnpm logs --request <requestId>
pnpm logs --run <runId>
pnpm logs --trace <traceId> --verbose
pnpm logs --warnings --limit 50
pnpm logs --errors --status 5xx --summary
pnpm logs --job system.resources.cleanup --follow
pnpm logs --min-duration 500 --json
```

`--status 4xx,5xx` 可以同时筛选两类状态。需要缩小范围时加 `--path`、`--job`、`--kind` 或 `--since <ISO>`。`--min-db` 按查询次数过滤，`--min-tx` 和 `--min-duration` 分别按事务和总耗时过滤，单位为毫秒。

## 查询成本回归

一条宽事件里 `dbQueries > 10` 是排查线索。判断是否存在 N+1 查询，关键在于同一请求里多返回几行数据，SQL 次数会不会随行数增长。

| 场景           | 怎么验证                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| 首屏或搜索     | 看实际发出的请求。树折叠时只取根层，展开后只查对应子节点。列表要核对每页条数与游标。                      |
| 逐行读取关联   | 固定筛选条件和页大小，分别让结果返回 1 条和多条。先确认新增数据确实在这一页，再比较 SQL 次数。            |
| 写入后回读     | 连同缓存失效后的回退路径一起记录。删掉多余查询后，核对响应和审计快照。加锁或重新鉴权所需的读取应保留。    |
| 大表扫描或聚合 | 在有代表性的数据上用相同参数执行 `EXPLAIN (ANALYZE, BUFFERS)`，比较修复前后的实际行数、循环次数和缓冲块。 |

<!-- module:departments -->

可以对照[用户查询成本用例](../apps/api/src/features/departments/user-query-cost.test.ts)查看如何同时验证业务结果和查询次数。

<!-- endmodule -->

## 缺陷与排障验证

先让同一条行为断言在旧实现上失败，修复后重跑，保留两次结果。如果连续修改仍未解决问题，回到浏览器发出的请求，用响应中的 `traceId` 找到对应宽事件，再检查 SQL 和业务错误码。从第一个偏离预期的环节开始做最小复现。

修订审查指南时，可以从历史缺陷里挑一对修复前后的改动，在新对话中分别交给审查助手，不提前告诉它答案。记录漏报和误报，才能判断指南是否真的有帮助。

## 可选的 Effect 诊断

把 [@effect/tsgo 0.80.0](https://github.com/Effect-TS/tsgo/blob/%40effect%2Ftsgo%400.80.0/README.md) 的 `effect-tsgo` 放进 PATH，或用 `EFFECT_TSGO_BIN` 指向可执行文件。在仓库根目录运行 `node scripts/dev/effect-diagnostics.ts --json`。命令不会安装依赖。

脚本用本地 TypeScript 文件清单核对 Effect 4 插件覆盖，报告三个用正反样本验证过的规则，分别是 `missingEffectContext`、`floatingEffectInVitest` 和 `missingStarInYieldEffectGen`。退出码 `0` 表示覆盖完整且没有命中，`1` 表示发现问题，`2` 表示工具或覆盖检查失败。遇到 `2` 先看 `coverage` 和 `error`，遇到 `1` 看 `findings`。交付前仍需类型检查和行为测试。

## 开发任务评测

`pnpm agent:eval` 用来比较开发助手完成同一任务的表现。它不调用模型。开发者只接收 `--prompt` 输出的需求和固定接口约定。省略该选项时，验收人可以看到范围和验收点。

```bash
pnpm agent:eval --json
pnpm agent:eval --task filter --prompt
```

每轮使用同一基线的独立工程和新对话。验收人从固定版本的独立工程运行断言，保存测试输出与差异。题库随仓库交付，需要盲测时在开发副本中隔离题库与验收脚本。裁剪任务使用最小模板。验收一次记一次尝试，失败也计入。每次人工纠正记一次干预。没有采集到 token 用量时填 `null`。

### 开发完成后单独验收

`--accept` 接受已安装依赖的候选工程根目录。自测可用 `.`。在验收端运行下列命令即可复跑，不依赖开发者写的测试或 `verify` 报告。

```bash
pnpm agent:eval --task notice-push --accept . --json
pnpm agent:eval --task filter --accept ../candidate --json
pnpm agent:eval --task crud --accept ../candidate --json
```

- `notice-push` 需要公告模块。两套独立的 PGlite 实例分别验证有无推送服务。先读未读数预热缓存，推送时通过另一个账号的请求立即读取。这里观察推送服务边界，未覆盖真实网络或跨实例送达。
- `filter` 检查三态、组合筛选、本人范围和总数，再在 Chromium 中从第二页切换和清空条件，检查实际请求。
- `crud` 检查商品写入、启停、分页和重复编码。只读账号写入被拒后核对商品表和审计表快照。浏览器切换中英文，核对列表内容和编辑入口。

后两题需要 Playwright Chromium。API 使用候选工程的迁移、oRPC 路由和权限拦截器，管理台使用候选页面和模拟接口。题目所要求的新功能在基线缺席时应失败。验收会在子进程执行候选代码并按需启动本机管理台，仅在隔离环境对可信副本运行。不要提供生产凭证。验收脚本可与候选分开维护，无法防御恶意代码篡改执行过程。

成功退出码为 0。断言失败或运行不完整返回非零，标准输出保留 JSON，具体诊断在标准错误流。每项 `reason` 为 `null` 表示通过。环境缺失、超时或断言清单不全会记为 `incomplete`。

要衡量操作查询是否有帮助，可用 `role-cap`、`notice-push`、`site-name` 和 `printing` 分别检查跨入口授权、公告推送时序、参数写入和独立 HTTP 插件。两组使用相同的故障变体和验收断言。比如在隔离副本里让角色上限恰好满额时也被拒绝，先确认角色服务回归确实失败，比较助手能否找到两个入口、选对测试并恢复边界行为。保留正常实现作为对照，避免把无须修改的代码当成缺陷。

将每轮结果保存成 JSON 数组中的一行。例如，助手加好了筛选，但清空筛选后仍停留在第二页，就可以这样记录。

```json
[
  {
    "task": "filter",
    "passed": false,
    "attempts": 1,
    "tokens": null,
    "interventions": 0,
    "misses": ["清空筛选未重置页码"],
    "evidence": "第 2 页清空后仍请求 page=2"
  }
]
```

用 `pnpm agent:eval --report results.json --json` 查看通过率、首次无干预通过率、平均尝试次数、已知 token 均值、人工干预和遗漏项。先看 `missingTasks` 还有哪些任务没测，再查 `byTask` 的样本量与结果。做得多的任务会更影响 `passRate`。若希望每个已测任务权重一样，看 `coveredTaskPassRate`。最低的单项通过率见 `lowestTaskPassRate`。

### 记录证据与前后配对

在候选工程运行第一条命令，回到固定的验收工程运行第二条。以下假设候选工程在同级目录 `candidate`，且 `--changed` 覆盖了本轮全部改动。

```bash
pnpm verify --changed --json > /tmp/verify-filter.json
pnpm agent:eval --task filter --variant v1 --artifact /tmp/verify-filter.json --accept ../candidate --json
```

把第二条命令返回的完整对象放进对应结果行的 `receipt`。前后两份报告用相同的任务和变体编号，每组各一行。准备好后再比较。

```bash
pnpm agent:eval --report candidate.json --baseline baseline.json --json
```

带 `--accept` 的回执分别记录工程验证 `verification` 和业务验收 `business.status`，任一未通过都不能将结果行标为通过。汇总分别查看 `engineering.passRate` 与 `business.passRate`。功能与隐含约束按断言统计，见 `featurePassRate`、`constraintPassRate` 和 `failures`。未完成计入分母，单列 `incomplete`。配对中的 `businessRegressions` 列出从通过变成失败的断言。

省略 `--accept` 时沿用人工独立验收，生成回执时在候选工程中运行命令。人工判定的行统计在 `manualRuns`，保留原有总体通过率，不计入自动业务通过率。两种模式不能互相配对。自动验收还会核对断言清单及脚本摘要，断言变化后需用同一版本复跑两组。

比较时会核对 Git 基线或派生锁、Node、依赖锁摘要、已安装领域和任务定义。结果列出哪些组进步或退步，以及尝试次数、人工干预、验证步骤和耗时的变化。差值按候选减基线计算。没有 `receipt` 的旧报告只能单独汇总。

显式传入的参数值不能为空。计划、缺少有效 `changes` 的报告、执行状态矛盾或单测摘要与步骤不符的报告会被拒绝。`execution` 记录命令是否成功。题目中每个 `scope` 模式至少要匹配一个未删除的验证路径，缺少的模式列在 `missingScope` 中。例如只验证用户服务，不能证明已为 `scope` 题补了拒绝回归。

即使执行成功，缺少指定范围、未运行单测或界面测试、根单测有跳过、TODO 或缺少应有结果时，`verification` 也会标为 `incomplete`。验证失败或不完整的行不能填通过。旧版回执缺少范围证据，需用原始验证报告重新生成。

记录保留原报告的 SHA-256，不复制日志，也不执行报告中的命令。环境信息采集自当时的工程，无法证明未提交内容相同或报告来源可信。请保留原报告、代码差异和业务断言，并单独检查权限、持久化、界面和模块裁剪结果。

<!-- module:ai -->

## AI 评估与 OTel 链路

要评估管理台里的 AI 助手，使用 `pnpm ai:eval`。若要比较开发助手改代码的效果，见[开发任务评测](#开发任务评测)。完整模板还有随 `pnpm test` 运行的 `apps/api/src/features/ai/eval.test.ts`。裁剪部门或导出模块后，这份跨模块用例不会交付。

**多轮对话**用 `pnpm ai:eval --dialogues --dry-run` 查看 [24 组场景](../scripts/ai/ai-eval-dialogues.ts)及合成数据。用 `pnpm ai:eval --dialogues --replay observations.json` 离线核对实际观测。输入为非空 JSON 数组，每项的 `id` 必须匹配场景且不能重复，`turns` 按顺序提供该场景每一轮的观测。按[回放测试](../scripts/ai/ai-eval-dialogues.test.mjs)准备合成样本和脱敏事件，核对会话延续、工具调用、页面效果及回执。预览结果不能直接回放。多轮模式只支持预览或回放，不调用真实模型，也不支持自定义单轮用例、裁判或基线。

先用 `pnpm ai:eval --dry-run` 预览 `scripts/ai/ai-eval-cases.json` 中的用例和评分维度。下面的命令会调用真实模型，可能产生费用。先确认模型、样本和预算，再按[模型配置定义](../apps/api/src/infra/ai/env.ts)配置并启动 API。真实模型评估默认不进入 CI。

本项目的 `/api/ai/chat` 要求使用已登录测试账号的 Cookie。可通过环境变量 `AI_EVAL_COOKIE` 或参数 `--cookie` 提供。只有目标服务另行支持 Bearer 时，才使用 `AI_EVAL_TOKEN` 或 `--token`。

```bash
pnpm ai:eval --save-baseline .ai-eval/baseline.json
pnpm ai:eval --baseline .ai-eval/baseline.json
pnpm ai:eval --judge --json
```

第一条保存基线。修改提示词、工具描述或 `AI_REDACT_FIELDS` 后再跑第二条对照。第三条额外启用模型评分。API 地址默认 `http://127.0.0.1:3000`，可通过 `AI_EVAL_BASE_URL` 或 `--base-url` 修改。来源校验失败时核对 `AI_EVAL_ORIGIN`。

追踪一次模型调用时，在 `verluma-ai` 下依次查看 `ai.generate`、`ai.step`、`ai.tool`。这些 span 由 `apps/api/src/infra/ai/telemetry.ts` 写入。`apps/api/src/infra/otel.layer.ts` 读取 `OTEL_SERVICE_NAME` 和 `OTEL_EXPORTER_OTLP_ENDPOINT`，为后者拼接 `/v1/traces` 与 `/v1/logs`。当前没有读取 `OTEL_EXPORTER_OTLP_HEADERS`，需要认证头时请扩展 exporter 或通过 Collector 转发。

<!-- endmodule -->
