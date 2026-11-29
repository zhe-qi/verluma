# 测试策略

> 目标：用机器可验证的信号对抗 AI 编程的 **Goodhart 定律**——「顺着自己写的有 bug 的实现，写出刚好能通过的弱测试」。

## 分层

| 层                         | 工具                                         | 目标                                     |
| :------------------------- | :------------------------------------------- | :--------------------------------------- |
| 契约原语 / `logic.ts`      | Vitest + `fast-check`                        | 用不变量和极端输入击穿手写样例的盲区     |
| `logic.ts` / contract core | Stryker + `@stryker-mutator/vitest-runner`   | 用变异体揪出「删掉分支测试仍绿」的水测试 |
| `service.ts` / `repo.ts`   | `@effect/vitest` + PGlite + Fastify `inject` | 验证事务、数据范围、错误码与真实 SQL     |
| 管理台组件                 | Vitest Browser Mode + Chromium               | 抽屉、表单、表格交互和像素级视觉回归     |
| 管理台页面                 | Playwright Smoke E2E                         | 登录 → 列表 → CRUD → 错误映射 → 403 兜底 |

日常运行 `pnpm test`，也可用 `pnpm test <文件路径>` 按文件筛选。匹配到零个文件时命令失败。管理台单元测试收集 `src/**/*.test.{ts,tsx}`，其中 `*.browser.test.{ts,tsx}` 由 Browser Mode 运行。

页面级流程验证运行 `pnpm --filter @verluma/admin test:e2e`。Playwright smoke 使用模拟 API 验证界面交互与错误反馈。

修复可稳定复现的 Bug 时，先让用例在旧实现上因目标行为失败，再在修复后重跑同一用例。记录失败断言及两次结果。例如，部门树的请求时机可运行 `pnpm --filter @verluma/admin test:e2e departments.spec.ts` 检查，断言覆盖首次展示、展开和重试。

评审异步流程时，先确定故障发生前哪些结果已经提交，再核对重试后用户会看到什么、哪些操作只能发生一次。例如，Webhook 补投递测试应检查入队消息是否指向原事件，以及重复消费是否会再次执行业务处理。使用队列替身时，注明测试覆盖到投递或消费的哪一步。

## Chromium 组件测试与视觉回归

在仓库根目录执行以下命令。首次运行需安装 Chromium，组件测试直接加载管理台样式，无需启动 API、数据库或管理台开发服务器。

```bash
pnpm --filter @verluma/admin test:browser:install
pnpm --filter @verluma/admin test:browser
```

- `*.browser.test.{ts,tsx}` 与被测组件放在同一源码目录。用 `vitest/browser` 的角色和可访问名称定位元素，用 `toMatchScreenshot()` 比对稳定状态。
- 将 `__screenshots__/` 中的基线与测试一同提交。Vitest 按操作系统保存基线。确认界面改动后，在对应平台执行 `pnpm --filter @verluma/admin test:browser --update=all`，检查 PNG 变化再提交。常规运行遇到缺失基线或截图差异超出阈值即失败。
- 已提供 Windows 和 Linux 基线。Linux 基线使用 `mcr.microsoft.com/playwright:v1.59.1-noble` 和 Node.js 26 生成。Linux CI 可沿用同一镜像及字体环境，直接执行组件测试命令。
- 失败时终端显示操作与断言的时间线，定位失败会附带相关 ARIA 树。打开 `apps/admin/.vitest/index.html`，选中失败用例，在 Trace 面板切换 DOM 和 Aria 查看失败现场。截图差异会同时生成实际图、基线图和差异图。CI 可归档整个 `apps/admin/.vitest/`。

## fast-check 约定

- 文件命名：与被测文件同目录，`*.property.test.ts`。
- 只测**纯函数**：金额分转换、分页游标编解码、`ERROR_CATALOG` 模板、状态跃迁表、PATCH 白名单、数据范围决策。
- 优先写不变量而不是复制实现：
  - `decimalToCents(centsToDecimal(c)) === c`
  - `decodeCursor(encodeCursor(payload))` 深等于 `payload`
  - `normalizeX(normalizeX(s)) === normalizeX(s)`
  - 状态机决策必须与 `*_TRANSITIONS` 真理表逐对一致
- 现有示例：
  - `libs/contract/src/core/*.property.test.ts`
  - `apps/api/src/features/_template/template.property.test.ts`
  - `apps/api/src/shared/scope-sql.property.test.ts`（行级数据范围 / 防提权）
  - `apps/api/src/features/system/{departments,users,params,roles,exports,resources}/logic.property.test.ts`

## 变异测试

```bash
pnpm mutation            # 只变异相对 HEAD 变更的 logic.ts / contract core
pnpm mutation -- --since origin/main
pnpm mutation -- --files apps/api/src/features/system/users/logic.ts
pnpm mutation -- --dry-run
pnpm mutation:all        # 忽略变更集，全量跑
```

- 配置：`stryker.config.mjs`，只打纯函数层：
  - `apps/api/src/features/**/logic.ts`
  - `apps/api/src/shared/scope-plan.ts`（安全关键：数据范围 / 防提权纯核心）
  - `libs/contract/src/core/**/*.ts`
- TS 7 兼容：Stryker 10 的 `TSConfigPreprocessor` 仍调用 TS 7 已移除的 `parseConfigFileTextToJson`，因此把 `tsconfigFile` 指向不存在的 `stryker.tsconfig.json` 以跳过沙箱路径重写。待 Stryker 支持 TS 7 后删除此绕过。
- 增量：`reports/stryker-incremental.json` 复用上次结果；`scripts/codegen/mutation.mjs` 用 `git diff` 只把变更文件传给 `--mutate`。
- 报告：`reports/mutation.html`（人看）与 `reports/mutation.json`（Agent 读）。
- 阈值：当前 `break: 0` 只报告不阻断；团队稳定后把 `low/high/break` 调到 70/90/60。
- 读报告：优先处理 **Survived** 变异体；若变异体是等价变异或不可达代码，在测试或 `logic.ts` 里说明后忽略，不要全局关规则。

## 新增变异目标

1. 在 `stryker.config.mjs` 的 `mutate` 增加文件或 glob。
2. 若新路径不匹配 `scripts/codegen/mutation.mjs` 的 `MUTABLE_PATTERNS`，同步更新正则。
3. 先补 property test，再跑 `pnpm mutation`；确保初始 dry run 全绿。

## AI 改动闭环

```text
改 logic.ts
  → 补/改 *.property.test.ts
  → pnpm test -- <相关测试>
  → pnpm mutation -- --dry-run  # 确认变更文件进入范围
  → pnpm mutation               # 只看变更文件
  → 存活变异体 → 补断言 → 重跑
  → pnpm check
```

## 本地真实导出验收（完整预设）

运行 `pnpm run setup --workflows` 并启动 API 和 Worker。在使用开发验证码桩的环境中，通过 `SMOKE_ADMIN_PASSWORD` 提供测试账号密码，再运行 `node --env-file=.env scripts/dev/smoke-export.mjs`。账号默认使用 `admin`，可用 `SMOKE_ADMIN_USERNAME` 指定具有字典读取和导出权限的账号。脚本会创建一条字典导出并保留验收记录，等待终态后下载私有文件，检查资源 ID、UTF-8 BOM 与 CSV 表头。
