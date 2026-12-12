---
name: extend-ai-capability
description: 在 Verluma 为管理台 AI 助手新增或修改业务查询工具、待审批写工具、页面导航与上下文读取时使用。
---

# 扩展 Verluma AI 助手能力

## 选择入口

- 查询和写入由所属业务切片贡献。参考[用户查询与更新](../../../apps/api/src/features/users/ai.ts)、[参数白名单与更新提案](../../../apps/api/src/features/params/ai.ts)或[公告创建提案](../../../apps/api/src/features/notices/ai.ts)。
- 页面导航和上下文读取按页面实际需要接入。仅新增普通 CRUD 页面或接口时，使用 `admin-crud-page` 或 `new-vertical-slice`。
- 定时清理等后台任务沿用 `tasks.ts` 的 `createTasks()` 与 Hatchet 验证流程。参考 [AI 保留期清理任务](../../../apps/api/src/features/ai/tasks.ts)。

## 注册能力

专属数据查询和编排分别放在业务切片的 `ai.repo.ts` 与 `ai.service.ts`，纯规则可用 `ai.logic.ts`，这些文件随 AI 模块移除。通用业务仍复用原切片。

在业务切片的 `ai.ts` 导出 `createAiCapabilities(): AiCapabilityContribution`，按需提供 `pages`、`readTools` 或 `writeTools`。运行 `pnpm gen` 更新 `ai-capabilities.gen.ts`。注册表由组合层注入，业务逻辑仍留在原切片。能力类型和构造器见 [`ai-capabilities.ts`](../../../apps/api/src/shared/ai-capabilities.ts)。

## 查询工具

- 用 `defineReadTool` 声明 Zod 输入、业务读权限与工具执行，复用业务 Service 的权限和数据范围。输入选项对应不同权限时，参考现有工具同步裁剪模型可见选项并在执行时校验。
- 模型所见字段用构造器的投影能力控制，卡片参数另按展示需要投影。查询按现有分页和筛选执行，只向模型提供完成任务所需的数据。可恢复的参数错误或歧义沿用已有结构化错误。疑似敏感字段按根 `AGENTS.md` 的人工闸门处理。

## 待审批写工具

- 用 `defineWriteTool` 声明业务写权限、预览所需读权限、输入 schema、`proposalSpec` 和 `buildProposal`。预览复用现有 `createPreview` / `updatePreview`。更新提案冻结目标和前置条件，并在审批重建提案时按 `lock` 参数读取受保护的现态。
- 创建提案需要区分审批卡和模型所见字段时，参考公告草稿的 `createFieldProjection`，分别声明 `cardArgs`、`modelArgs` 和 `result`。字段或投影语义变化时同步升级 `version`，并验证旧快照在当前权限和脱敏规则下的回放结果。
- `execute` 复用现有业务写 Service 与同事务业务审计。提案生成只写 AI 执行账本，实际业务写交给 [`decideAiTool`](../../../apps/api/src/features/ai/service.ts) 的审批流程，由它复核当前权限、来源和提案前置条件，并按执行 ID 做幂等处理。
- 审计展示涉及受行级范围约束的目标时，参考用户工具的 `filterVisibleAuditTargetIds`，按当前范围批量检查目标可见性。

## 接入管理台页面

- 业务切片的 `pages` 登记路径、标题和读权限，执行 `pnpm gen` 同步导航映射，由 [`navigation.ts`](../../../apps/admin/src/features/ai/navigation.ts) 消费。新增快捷提示词时按需更新 [`commands.ts`](../../../apps/admin/src/features/ai/commands.ts)。
- 需要让助手应用或读取列表筛选时复用 `useAiListSearch`，需要读取选中项时按业务权限接入 `useAiPageSelection`。参考[用户页](../../../apps/admin/src/features/system/users/index.tsx)。这些快照随当前路由更新，实际业务记录仍通过服务端权限和数据范围读取。

## 验收

- 执行 `pnpm gen:check` 与 `pnpm typecheck`。用 `pnpm context ai --json` 查看当前测试。安装部门与导入导出模块时可复用 `eval.test.ts` 的确定性评估，页面交互参考 [AI 助手 E2E](../../../apps/admin/e2e/ai-assistant.spec.ts)。
- 查询核对无权调用、行级范围和模型出站字段。写操作核对审批前无业务写入、批准后记录业务审计、目标或权限变化时拒绝执行、重复批准只写一次。页面能力核对无权路由及切换标签后的上下文归属。
- 需要对比提示词和工具调用效果时，按 [AI 评估与 OTel 链路](../../../docs/ai-workflow.md#ai-评估与-otel-链路)运行真模型评估。
