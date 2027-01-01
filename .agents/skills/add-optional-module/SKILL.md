---
name: add-optional-module
description: 在 Verluma 模板仓新增可裁剪模块、声明装配依赖或调整模块交付文件时使用。
---

# 可裁剪模块

先按[模块边界](../../../AGENTS.md#模块边界)区分模板仓和派生工程。派生工程可用 [ModuleManifest](../../../apps/api/src/shared/module-manifest.ts) 接入业务，交付矩阵由模板仓维护。

- 基于[垂直切片](../new-vertical-slice/SKILL.md)声明 moduleManifest。id 与目录名一致，deps 只声明硬依赖，files 按现有模板约定列出模块私有文件。插件的模块入口与普通业务域不同。
- 核心不能直接导入可能消失的实现。核对已安装与未安装的管理台入口、路由加载器、菜单、预取、页面骨架、权限、任务、测试夹具和文档链接。
- 模板仓装配时，`exports` 与 `imports` 共用入口，保留中心须显式指定 `--tables csv`、`--tables excelize` 或 `--tables csv,excelize`。移除中心用 `--without exports,imports`，上下文引擎仍可单独选表格组件。区分装配选择与运行时可用性，检查单选、双选和无组件时的格式目录。
- 核对新增依赖归属、工作区 catalog、生成器的交付白名单和初始迁移原生 SQL。跨模块测试需要在模板的 testRequirements 中声明完整依赖。
- 生成注册表并同步变更的权限后，按[验证约定](../../../AGENTS.md#验证)检查装配与缺省行为。区分未装模块和已安装但没有权限的状态。
