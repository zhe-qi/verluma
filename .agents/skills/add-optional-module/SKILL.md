---
name: add-optional-module
description: 在 Verluma 模板仓新增可裁剪模块、声明装配依赖或调整模块交付文件时使用。
---

# 可裁剪模块

先按[模块边界](../../../AGENTS.md#模块边界)区分模板仓和派生工程。派生工程可用 [ModuleManifest](../../../apps/api/src/shared/module-manifest.ts) 接入业务。新项目按源仓的 `initialize-verluma` 指引在独立副本初始化，仅适用于空库。

- 基于[垂直切片](../new-vertical-slice/SKILL.md)声明 moduleManifest。id 与目录名一致，deps 只声明硬依赖，files 按现有模板约定列出模块私有文件。插件的模块入口与普通业务域不同。
- 核心不能直接导入可能消失的实现。核对已安装与未安装的管理台入口、路由加载器、菜单、预取、页面骨架、权限、任务、测试夹具和文档链接。
- `exports` 与 `imports` 共用入口，须同时保留或移除。中心至少需要 CSV 或 Excelize 之一，上下文引擎可独立使用表格组件。按已安装引擎及自检结果验证格式目录。
- 源仓核对 `scripts/template/modules.mjs` 的测试前置条件和 `scripts/template/modules.gen.mjs` 的生成结果。检查共享实现的实际使用方、缺省绑定、工作区依赖、原生资产及守卫 SQL 标记。导出依赖的共享端口本身不要求保留提案表。跨域用例仍适用的核心断言须保留。
- 生成注册表并同步变更的权限后，按[验证约定](../../../AGENTS.md#验证)检查装配与缺省行为。区分未装模块和已安装但没有权限的状态。
