---
name: extend-ai-capability
description: 在 Verluma 为内置或外部助手新增共享查询、运行时业务技能，或修改内置助手的待审批写工具、页面导航与上下文读取时使用。
---

# 扩展 Verluma AI 助手能力

## 选择入口

先查[安全不变量](../../../docs/security.md#业务数据助手与文件)。工具、页面选择、审批及历史回放沿用正式业务操作，按[模块边界](../../../AGENTS.md#模块边界)核对多项权限和数据范围。快照保存实际读取边界，缺失或缩权时拒绝复用。诊断成员权限等敏感查询使用 `currentTurnOnly`。

- 查询和写入由所属业务切片贡献。参考[用户查询与更新](../../../apps/api/src/features/users/ai.ts)、[参数白名单与更新提案](../../../apps/api/src/features/params/ai.ts)或[公告创建提案](../../../apps/api/src/features/notices/ai.ts)。
- 接入知识库引用或个人记忆时，先核对 `context-engine` 是否安装。已安装时按同名 Skill 检查受众、撤权和模型出站。每次使用前复核来源，资料引用只能证明文档内容，实时业务状态通过授权查询获取，操作结果以服务回执为准。未安装时验证普通助手路径。
- 页面导航和上下文读取按页面实际需要接入。仅新增普通 CRUD 页面或接口时，使用 `admin-crud-page` 或 `new-vertical-slice`。
- 定时清理等后台任务沿用 `tasks.ts` 的 `createTasks()` 与 Hatchet 验证流程。参考 [AI 保留期清理任务](../../../apps/api/src/features/ai/tasks.ts)。

## 标准 CRUD 的内置助手

- 已实现业务列表、精确查询和新增接口时，运行 `pnpm run slice orders --label 订单 --ai order`。这只生成切片内的 `ai.ts.example`。新建纯规则切片也会得到示例，保持未启用，直到业务契约、范围和页面完成。按实际资源名、服务签名和页面路径修改示例，删掉不需要的分支。审查后再改名为 `ai.ts`。
- [标准构造器](../../../apps/api/src/shared/ai/crud.ts)要求直接导出 `createAiCapabilities = defineCrudAi({...})`。使用本切片的 `adminContract.<key>.<procedure>`。工具名要稳定。读操作只接受固定读权限的管理端 GET。用 `one.input` 指定单条查询参数，`search` 指定可导航和查询的 keyword、status。列表自动限制 page、pageSize，每页至多 50 条。用 `fields` 同时约束单条结果和分页行的标量输出。手写切片可单独用 `defineCrudList`，参考[字典项查询](../../../apps/api/src/features/dicts/ai.ts)。所有查询都要复用真实范围条件。
- `form` 仅适用于无需再次验证身份的标准新增 POST。声明同资源写权限、必填字符串 `input`、不允许改动的定位字段 `identity` 和按 `({ id }, scope)` 读库的 `read`。按当前范围核实 ID、创建人、更新人、创建和更新时间、软删状态、初始修订（如有）及实际提交字段。可用 `check(row, receipt)` 追加条件。非标准编辑、富文本、查重、审批及高风险操作继续走专用入口。不会派生写工具或外部 MCP。
- 仅内置使用的关联查询可用 [defineAiRelation](../../../apps/api/src/shared/ai/relation.ts)。`from` 与 `to` 各声明一端读权限，只实现允许的 `forward`、`reverse`。按两端安装情况装配，范围过滤和反向去重须在数据库分页计数前完成。安装部门模块后，可在 `apps/api/src/features/departments/ai.ts` 查看双向查询。
- 管理台按 [CRUD 页面指南](../admin-crud-page/SKILL.md) 绑定列表和编辑框。运行 `pnpm run gen`、`pnpm run gen:check`、`pnpm test apps/api/src/features/ai/crud.test.ts`。生成阶段核对静态声明和已安装权限，装配时校验实际契约、方法、身份复验和字段。通用用例从已装配的声明和契约检查权限、参数、投影与表单。另验真实查询范围、人工保存、撤权、回执重放以及卸载 AI 后的人工路径。回调是否遵守范围和只读要求仍须审查。

## 一份只读声明接入两个入口

已有 CRUD 时运行 `pnpm run slice orders --label 订单 --agent order`，只生成默认关闭的 `agent.ts.example`。核对实际契约和服务签名，审查后再改名为 `agent.ts`。运行 `pnpm context notices --json` 查看 `agentQueries` 的权限、出站字段和发布声明，以及 `businessSkills` 的工具依赖。一个切片可直接导出多条不同名的[共享查询](../../../apps/api/src/shared/agent-query.ts)，不需要新增页面、菜单或表。

- 单项与聚合查询使用 `export const statusById = defineAgentQuery({...})`。未命中返回 null 时声明 `nullable: true`，参考[字典精确查询](../../../apps/api/src/features/dicts/agent.ts)。聚合由领域服务在范围过滤后计算，参考[字典可用性](../../../apps/api/src/features/dict-health/agent.ts)。
- 分页查询用 `defineAgentList`。`shape` 只列业务筛选项，页码默认 1，每页默认 20、最多 50。服务须先按权限、可见范围、启停与软删条件筛选，再计算总数和分页。参考[公告单条与列表](../../../apps/api/src/features/notices/agent.ts)。
- `required` 只接受固定读权限。关联查询用 `['role:read', 'user:read']` 声明两端权限，在领域查询里复查两端可见范围和运行态、管理态口径，参考[角色成员](../../../apps/api/src/features/roles/agent.ts)。`output` 必须是非空对象字面量，逐项引用契约，分页时只列行字段。内置端确需的额外行字段放入 `embeddedOnly`。两个入口都不得接收代查主体、声明 `items` 或派生写操作。

- 默认只供 Embedded 使用，沿用模型字段脱敏、权限和历史投影。对外查询须显式声明 `external: true`、固定工具名和审计资源 `resource`，例如公告的 `notice:read` 与 `notice`、字典的 `dict:read` 与 `dict_type`。新增领域须同步审查客户端允许范围、员工委托、业务读权限、出站字段和审计契约。不要借用其他领域的权限。
- 外部工具每次按委托和当前账号权限取交集，输入禁止未知字段，结果先按 `output` 投影。外部宿主可以看到该投影的所有字段，勿依赖模型脱敏保护外部数据。普通共享查询不得产生写入、返回原始记录、生成交接令牌或接收调用者提供的主体。
- 外部发布依赖独立适配模块时，用 `externalAdapter` 声明模块 ID，例如 `external-dicts`。移除该适配后，内置助手仍可使用同一个共享查询。
- 分页会增加可检索的数据时，使用 `externalScope` 增加同领域的 `:list` 委托要求，另审查并配置客户端允许范围。公告列表需同时满足 `notice:read` 和 `notice:list`，已有单条查询的委托不会自动扩大。
- 运行 `pnpm gen`，检查已安装的入口是否自动导入该声明。同一名称不要再写入 `ai.ts` 或 `external.ts`。前者保留页面、动态权限与专用模型能力，后者只处理额外交接等协议需求。运行 `pnpm test apps/api/src/features/dict-health/ai.test.ts`，另装 External 时再跑 `pnpm test apps/api/src/http/plugins/external.plugin.test.ts`。检查缺权、未显式发布、额外参数与出站字段，移除模块后检查目录消失。
- 受控写入须另走[提案服务](../../../apps/api/src/features/proposals/service.ts)。切换时先停收，在途提案按编号查账，未决项不得自动转换为新请求。下方旧审批流程只适用于保留的聊天工具。

## 注册能力

专属数据查询和编排分别放在业务切片的 `ai.repo.ts` 与 `ai.service.ts`，纯规则可用 `ai.logic.ts`，这些文件随 AI 模块移除。通用业务仍复用原切片。

在业务切片的 `ai.ts` 导出 `createAiCapabilities(): AiCapabilityContribution`，按需提供 `pages`、`readTools` 或 `writeTools`。运行 `pnpm gen` 更新 `ai-capabilities.gen.ts`。注册表由组合层注入，业务逻辑仍留在原切片。能力类型和构造器见 [`ai-capabilities.ts`](../../../apps/api/src/shared/ai/capabilities.ts)。

## 查询工具

- 用 `defineReadTool` 声明 Zod 输入、业务读权限与工具执行，复用业务 Service 的权限和数据范围。输入选项对应不同权限时，参考现有工具同步裁剪模型可见选项并在执行时校验。
- 模型所见字段用构造器的投影能力控制，卡片参数另按展示需要投影。偏移分页查询在 `ai.ts` 使用 `offsetFields` 指定逐行字段，卡片和模型共用基础白名单，额外只给卡片的既有字段用 `cardOnlyFields`。回放不得从卡片扩充模型历史。分页保留 page、pageSize、total、totalPages。游标和自定义聚合须显式适配。可恢复的参数错误或歧义沿用已有结构化错误。疑似敏感字段按[核心工程约定](../../../AGENTS.md#核心工程约定)与用户确认处理方式。
- 依赖其他成员当前授权的诊断可以声明 `currentTurnOnly: true`。参考[菜单权限核对](../../../apps/api/src/features/users/ai.service.ts)，先查目标可见性，再按目标的有效主体求值。该轮不留存诊断正文和回答，历史回放需要重新查询。

## 随领域提供业务技能

在切片的 `skills/<name>/SKILL.md` 写审查过的业务说明，参考[字典维护](../../../apps/api/src/features/dicts/skills/dict-maintenance/SKILL.md)。目录名与 `name` 相同，`description` 说明何时使用。元数据 `verluma-status` 取 `enabled` 或 `disabled`，`verluma-requires` 用空格分隔必需的固定读权限工具名。正文给出核对依据、歧义处理和停止条件。不要放密钥、个人信息或可执行脚本。

业务切片的技能默认只供内置助手使用。确需共享时，在 `metadata` 的 `verluma-requires` 之后显式写 `verluma-external: true`，只依赖已发布的共享查询，参考[公告状态核对](../../../apps/api/src/features/notices/skills/notice-status/SKILL.md)。管理台页面操作说明保留在内置技能。运行 `pnpm gen`，核对版本和工具名。模型先看到获授权的目录，再通过 `readBusinessSkill` 读取正文。缺任一工具、委托或当前权限时，核对目录和正文都不可获取。禁用后重新生成并构建，检查同权限下的查询结论保持一致。技能不能授权工具。

## 待审批写工具

- 用 `defineWriteTool` 声明业务写权限、预览所需读权限、输入 schema、`proposalSpec` 和 `buildProposal`。预览复用现有 `createPreview` / `updatePreview`。更新提案冻结目标和前置条件，并在审批重建提案时按 `lock` 参数读取受保护的现态。
- 创建提案需要区分审批卡和模型所见字段时，参考公告草稿的 `createFieldProjection`，分别声明 `cardArgs`、`modelArgs` 和 `result`。字段或投影语义变化时同步升级 `version`，并验证旧快照在当前权限和脱敏规则下的回放结果。
- `execute` 复用现有业务写 Service 与同事务业务审计。提案生成只写 AI 执行账本，实际业务写交给 [`decideAiTool`](../../../apps/api/src/features/ai/service.ts) 的审批流程，由它复核当前权限、来源和提案前置条件，并按执行 ID 做幂等处理。
- 审计展示涉及受行级范围约束的目标时，参考用户工具的 `filterVisibleAuditTargetIds`，按当前范围批量检查目标可见性。

## 接入管理台页面

- 业务切片的 `pages` 登记路径、标题和读权限，执行 `pnpm gen` 同步导航映射，由 [`navigation.ts`](../../../apps/admin/src/features/ai/navigation.ts) 消费。新增快捷提示词时按需更新 [`commands.ts`](../../../apps/admin/src/features/ai/commands.ts)。
- 列表页面在 `pages` 中用字面量声明路径、权限和允许导航设置的 `search` 字段，后者只支持 `keyword` 和 `status`。额外只读筛选项放入 `observedFilters`。在页面容器从 `@/app/modules/ai.gen` 引入 `useAiListSearch`，传路径、应用筛选的回调、当前实际筛选。只传允许读取的字符串值或 `undefined`，不要传整个表单或地址栏。参考[角色页](../../../apps/admin/src/features/system/roles/index.tsx)。
- 用发问时的请求分别验证筛选变化、切到别处再返回、关闭并重开同路径。旧请求均应读不到状态。再用新请求点名仍打开的标签，应能读取当前获准的字段。
- 确有多选的页面声明 `selectionPermission`，按行限制访问的页面同时提供 `filterVisibleSelectionIds` 批量复核样本。参考[用户能力](../../../apps/api/src/features/users/ai.ts)和[用户页](../../../apps/admin/src/features/system/users/index.tsx)。将当前完整选择传给 `useAiPageSelection`，不要自行截断。总量来自浏览器，最多 20 个 ID 供当前轮观察，批量业务必须独立核定范围。未声明选择权限时不接受选中项。
- 标准表单参考[公告声明](../../../apps/api/src/features/notices/ai.ts)、[参数声明](../../../apps/api/src/features/params/ai.ts)和[参数编辑](../../../apps/admin/src/features/system/params/index.tsx)。在 `pages` 的当前页声明 `form`（字面量或同文件常量）。填入同资源写权限 `permission`、用途 `description`、严格输入 `schema`、`prepare` 和 `verify`。前者在权限核验后返回最小字符串字段映射，后者按本次操作者与数据范围回读，检查业务 ID、时间、状态、修订和用户最终提交值。只读或范围外目标拒绝。不能将需身份复验的操作派生为写工具，保存继续走原手工接口。
- 页面从 `@/app/modules/ai.gen` 引用 `useAiFormRun(pathname, { required, blocked, getDraft, prepare })`。required 列出业务读写权限。表单占用、脏状态或保存中设置 blocked。能原地编辑时 getDraft 返回每次编辑后更新的不可变快照。异步 prepare(fields, signal) 只加载和校验，返回预填函数，真正修改表单只在该函数中执行并返回是否成功。保存成功先调用 `finish({ id, updatedAt, values })` 再关闭，取消调用 `finish()`。回执的 values 取用户提交时按契约规范化的字段，ID 和修订取保存响应，不可把响应值当作用户输入。TanStack Form 使用动态默认值时，预填可用 `form.reset(values, { keepDefaultValues: true })`，验证重新渲染后字段仍在。切换视图或晚到时拒绝重放，刷新只读回执。没有 AI 时保留同一人工保存入口。核对 [模块回退](../../../apps/admin/src/app/modules/module-fallbacks.test.ts)和[浏览器交接](../../../apps/admin/e2e/ai-assistant.spec.ts)。
- 专用查重流程参考[字典页](../../../apps/admin/src/features/system/dicts/index.tsx)与[页面任务](../../../apps/admin/src/features/ai/use-dict-run.tsx)。页面只提供占用状态、打开详情和校验后预填的回调，用现有保存接口成功返回的 ID 报告结果。切页、关页、接管或撤权时撤销动作。服务端按编码和 ID 核实保存。当前任务只处理字典类型，其他表单需独立声明允许字段和结果核验逻辑。

## 验收

- 按[验证约定](../../../AGENTS.md#验证)选择检查范围，确认覆盖生成一致性与相关类型检查。用 `pnpm context ai --json` 查看当前测试。安装部门与导入导出模块时可复用 `eval.test.ts` 的确定性评估，页面交互参考 [AI 助手 E2E](../../../apps/admin/e2e/ai-assistant.spec.ts)。
- 查询核对无权调用、行级范围和模型出站字段。写操作核对审批前无业务写入、批准后记录业务审计、目标或权限变化时拒绝执行、重复批准只写一次。页面能力核对无权路由及切换标签后的上下文归属。
- 离线原型用 `pnpm test apps/api/src/features/ai/eval-pilot.test.ts`。字典页用 `pnpm --filter @verluma/admin test:e2e e2e/ai-dict-run.spec.ts`。真模型评估会产生出站请求和费用，按已获授权的模型、样本及预算执行，见 [AI 评估与 OTel 链路](../../../docs/ai-workflow.md#ai-评估与-otel-链路)。
