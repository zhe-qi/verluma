# 审批流程设计器与采购示例

拥有「设计与发布审批流程」权限时，从「审批管理」打开「流程定义」进入 `/approval-flow`。可搜索流程定义、新建草稿，或打开已有定义进入独立编辑页 `/approval-flow/<id>/edit`。可通过面包屑或「流程定义」页签切回列表。业务类型和条件字段由项目已接入的业务适配器提供。节点文字和数值在失焦或按 Enter 时应用，单选、下拉和已确认的人员选择即时应用。服务端草稿在编辑暂停后自动保存并检查修订号，保存失败时可重试。发布会创建独立版本，审批申请使用发起时的发布版本。「服务端模拟」可选择当前画布或历史发布版本，输入条件数值和节点决定后查看模拟路径。

真实节点可指定角色、人员或申请人所在组织的负责人。人员和角色选择器使用管理台目录并复用其读取权限。组织负责人选项随服务端能力启用，实际负责人在发起时解析。

点击「采购审批示例」进入 `/approval-flow?mode=example`。预置流程先由主管审批。主管通过后，低于 ¥10,000 的申请直接通过，达到 ¥10,000 的申请进入财务会签。财务三人中两人通过即达标，剩余票数已不足以达标时立即驳回。

| 场景             | 投票顺序                                   | 预期结果 |
| ---------------- | ------------------------------------------ | -------- |
| ¥9,999           | 主管通过                                   | 直接通过 |
| ¥10,000          | 主管通过、两名财务审批人通过               | 会签通过 |
| ¥10,001          | 主管通过、一名财务审批人驳回、其余两人通过 | 会签通过 |
| 主管驳回         | 主管驳回                                   | 提前结束 |
| 财务会签未达门槛 | 主管通过、两名财务审批人驳回               | 提前结束 |

在「场景」页签可一次重跑上述场景并展开预期路径和实际路径。手动模拟完成后可保存当前金额、投票顺序、结果与路径为自定义场景。

## 集成方式

在仓库根目录运行以下命令，可从 xyflow 的 React Flow UI registry 获取节点和端口组件。组件源码落在 `apps/admin/src/components`。依赖版本由工作区 catalog 管理。

```sh
cd apps/admin
pnpm dlx shadcn@latest add https://ui.reactflow.dev/base-node https://ui.reactflow.dev/base-handle
```

React Flow 的 JS 和样式随审批流路由按需加载。全局 CSS 声明 `base`、`xyflow`、`components` 和 `utilities` 的层级顺序。画布继承管理台的主题变量和明暗模式。[React Flow UI 安装说明](https://reactflow.dev/ui) · [React Flow 13 样式说明](https://reactflow.dev/learn/troubleshooting/migrate-to-v13#styles-now-live-in-a-css-layer)

## 实现约定

- [workflow.ts](workflow.ts) 维护版本化流程和端口规则。版本 3 支持按角色、指定人员或申请人所在组织的负责人指派，也可为条件节点指定业务字段。导入版本 1 或 2 时，原审批人和票数会转换为指定人员配置。示例审批人 ID 用于识别跨角色的重复投票。
- [workflow-directory.ts](workflow-directory.ts) 提供纯前端演示组织目录，角色与人员按稳定 ID 引用。属性面板支持搜索角色、按角色解析候选人数，以及在分页选择器中按名称、编号和部门跨页选择人员。真实目录选择器在审批模块中通过 RPC 按需检索与分页。
- [workflow-canvas.tsx](workflow-canvas.tsx) 将流程投影为 React Flow 节点和连线。拖动结束只提交一次历史记录。属性面板支持键盘修改或断开分支。[React Flow 无障碍指南](https://reactflow.dev/learn/advanced-use/accessibility)
- [workflow-layout.ts](workflow-layout.ts) 按拓扑层整理画布，单次整理可以撤销。同层延续手动布局的上下顺序，未连通节点放在图下方。[React Flow 布局指南](https://reactflow.dev/learn/layouting/layouting)
- [workflow-transfer.tsx](workflow-transfer.tsx) 导出带版本的流程 JSON。导入复用草稿校验，预览节点、属性、位置与连线差异，确认后一次应用，可以撤销。[approvals-ui 变更复核](https://github.com/DylanMerigaud/approvals-ui#editing-ops-not-regeneration)
- [workflow-run.ts](workflow-run.ts) 为手动模拟和场景回放提供同一套选路与投票逻辑。同一审批人在一个节点只能投一票。模拟结束可将结果保存到当前浏览器。[Camunda 流程测试模式](https://docs.camunda.io/docs/components/hub/workspace/modeler/validation/test-your-process/)

## 审批策略提醒

真实草稿校验检查缺失端口、不可达节点、条件字段和指派设置，还要求每条通过路径经过人工通过。发布与服务端模拟会再次校验图。采购示例会按金额区间识别相互矛盾的分支，也会提醒高额采购缺少跨角色复核及重复审批。点击问题可以定位画布节点，模拟会标出实际重复投通过票的示例审批人。[approvals-ui 策略校验](https://github.com/DylanMerigaud/approvals-ui#the-policy-lint)

示例流程和自定义场景按登录账号分别保存在当前浏览器。真实流程定义、草稿与已发布版本保存在服务端。流程 JSON 包含节点位置，可以复制到其他浏览器。导入未接完线的草稿后，可在画布修复问题再开始模拟。
