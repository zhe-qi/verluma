---
name: add-optional-module
description: 在 Verluma 模板仓新增可裁剪模块、声明装配依赖或调整模块交付文件时使用。
---

# 可裁剪模块

先核对根目录是否有 `scripts/template/`。派生工程可用 [ModuleManifest](../../../apps/api/src/shared/module-manifest.ts) 接入业务，交付矩阵由模板仓维护。

- 基于[垂直切片](../new-vertical-slice/SKILL.md)声明 moduleManifest。id 与目录名一致，deps 只声明硬依赖，files 按现有模板约定列出模块私有文件。插件的模块入口与普通业务域不同。
- 核心不能直接导入可能消失的实现。核对已安装与未安装的管理台入口、路由加载器、菜单、预取、页面骨架、权限、任务、测试夹具和文档链接。
- 核对新增依赖归属、工作区 catalog、生成器的交付白名单和初始迁移原生 SQL。跨模块测试需要在模板的 testRequirements 中声明完整依赖。
- 运行 `pnpm gen`，如涉及权限再同步 Cedar。用 `pnpm verify --changed --plan` 检查计划。模板仓分别生成包含和排除模块的项目，验证静态检查、路由入口、权限、迁移和缺省行为。区分未装模块和已安装但没有权限的状态。
