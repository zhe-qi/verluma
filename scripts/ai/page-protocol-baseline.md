# 页面协议离线基线

2026-12-24，Node 26.15.1。基线为 `6637debbac8b41b511524a43cfc7e9abe1b9975b` 加当时工作区的 `apps/api/src/http/ai-tools.ts`，该文件 SHA-256 为 `1297cf98afce297300b1c0f52edf1e6f79131387d53d8287e8ca503b1ca9f861`。同目录已有未跟踪的 `ai-tools.test.ts`，没有加载它。仅检出该提交不能还原当时的工具目录。

## 改动前实测

直接调用正式的 `AiChatRequestSchema.parse` 和 `describeAiTools`，传入用户管理路径、`browserPageRead: true`、`pageProtocol: 2` 与 `ai:use`、`user:read`。U02 另传 `answerOnly: true`。只检查契约和模型可见的工具，未连接模型或数据库，没有发送页面请求。原有单轮评估试运行列出 9 个场景，与下表的 9 个检查点相互独立。

| 检查点         | 预期工具         | 旧目录里的导航工具            | 预期工具可用 |
| -------------- | ---------------- | ----------------------------- | ------------ |
| U01.2          | applyPageFilters | navigateToPage / client       | 否           |
| U01.3          | applyPageFilters | navigateToPage / client       | 否           |
| U02            | queryUsers       | 无                            | 是           |
| U03            | applyPageFilters | 无                            | 否           |
| U04            | openPage         | 无                            | 否           |
| U05.1 给出总数 | applyPageFilters | navigateToPage / client       | 否           |
| U05.2 统计总数 | applyPageFilters | navigateToPage / browser-read | 否           |
| U06            | applyPageFilters | navigateToPage / client       | 否           |
| U10            | applyPageFilters | 无                            | 否           |

旧契约在所有检查点均丢弃协议版本，也丢弃 U02 的仅回答标识。完整断言通过 0/9，退出码 1。对候选工作区复跑通过 9/9，退出码 0。用保存的原始文件和上述提交的其余源码重新加载旧版，最终脚本输出与首次旧版实测逐字节一致。

## 补充目录检查

固定用例写成后，用相同的旧版源码离线补测 U01–U15。增加 `role:read` 以覆盖 U11，按预期路径逐轮检查必要工具、旧导航和显式仅回答时的禁用项。共 312 条轨迹、440 轮、42 种不同输入文本，按相同输入、路径和回答模式复用工具目录。旧版通过 188/440，失败 252 轮，涉及 220 条轨迹。首轮候选通过 436/440，剩余 4 轮均为 U04「去用户管理，原来的条件别动」缺少 `openPage`。修复保留原条件的打开请求后，同一组目录检查通过 440/440，退出码 0。

目录检查不运行对话，也不模拟账号权限变化、切页或其他人工操作。通过数无法衡量模型选对工具、参数正确、真实列表加载、回执可信或最终任务完成率。

## 复跑

```sh
node scripts/ai/ai-eval-probe.mjs
node scripts/ai/ai-eval-probe.mjs --matrix
node scripts/ai/ai-eval.ts --dialogues --dry-run --json
pnpm exec vp test run --config vite.config.ts scripts/ai/ai-eval-dialogues.test.mjs scripts/ai/ai-eval.test.mjs
```

多轮试运行枚举 24 组的 408 条合成轨迹、590 轮，不执行模型。根 Vitest 默认只收录原有脚本测试，上面的命令显式运行两份。用 `node scripts/ai/ai-eval.ts --replay <path>` 核对脱敏观测数组。每条含场景 `id` 和有序 `turns`，格式见新增测试的 U01 场景。驱动从实际请求记录 `sentConversationId`（首轮为 null）和可选 `sentClarification`，从受控工具目录和调用记录取 `offered`、`calls`，从页面或审计记录取 `effects` 和 `facts`，另传流事件 `events`。页面应答端区分 `browser` 和 `synthetic`。回执结果为 `verified`、`partial`、`unknown` 或 `rejected`。仅使用合成数据，不能把脚本预期复制成实际观测。回放不核实文件来源，也不会发起真实请求。

## 预设动作复核

完整安装、启用审批的合成用例可在仓库根目录执行以下离线检查。环境变量只对这一条命令有效，脚本不启动服务，不执行写入。

```sh
AGENT_WRITES=enabled node scripts/ai/ai-eval-probe.mjs --decisions
```

该检查逐轮将夹具中的输入交给当前工具目录和页面规划函数。查询来源、范围选项、原始布局及预填阶段均由合成数据给出，核对单个页面动作、限定范围、需核对总数以及工作台候选。并发动作、失效标签、浏览器实际变化和数据库效果需另由 HTTP、浏览器及服务测试验证。不要把通过轮数记为模型成功数。

2026-12-24 初轮通过 562/590。自动检查暴露了「替我填一下公告表单」未进入预填，以及「把趋势图拉宽到整行」和「工作台上那张趋势图调宽到整行」没有可恢复候选。另两类偏差来自检查程序本身，已为独立审批场景提供完整合成权限，并把同批多动作留给整步拒绝测试。复跑通过 590/590。

## 回退

服务进程的 `AI_DISABLED_ACTIONS` 以英文逗号分隔，可填 `openPage`、`applyPageFilters`、`clarification`、`prefillPageForm`、`selectDisabledUsers`、`previewSelectedUsersForDisable`、`inspectDictionary`、`editWorkbench` 或具体写工具名。`*` 关闭聊天中的自动操作和新提案，保留授权查询。按服务实例同步配置并重启后生效。需要阻止新写提案时同时遵循现有 `AGENT_WRITES` 策略。已提交的审批和既有业务操作仍按各自的回执、审计与补偿流程处理。
