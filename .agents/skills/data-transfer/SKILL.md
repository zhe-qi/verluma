---
name: data-transfer
description: 在 Verluma 修改导入导出中心、CSV 或 XLSX 格式能力、后台文件任务、重试和下载授权时使用。知识库文档解析另见 context-engine。
---

# 数据导入导出

用 `pnpm context imports --json` 或 `pnpm context exports --json` 定位服务、任务和测试。先核对[安全不变量](../../../docs/security.md#业务数据助手与文件)，表格引擎依赖见[可裁剪模块](../add-optional-module/SKILL.md)。

## 格式与文件

- CSV 由 csv 组件提供，XLSX 由 excelize 提供。通过 [table-capabilities.ts](../../../apps/api/src/infra/table-capabilities.ts) 查询运行时可用格式。入口、服务和任务执行时都要核对，缺件或协议不兼容时拒绝相应格式，保留其他可用格式。
- 复用 [transfer-sheet.ts](../../../apps/api/src/infra/transfer-sheet.ts) 的流式读写和预算。按实际内容校验格式、表头、列数、行数和大小。区分源文件行号与记录序号，用含引号内换行的 CSV、多工作表 XLSX 验证错误定位。检查超限、中断后的临时文件清理。
- 导入时核对上传人、资源用途、对象版本和摘要，确保预检与执行使用同一份内容。用重复投递、部分错误和撤权检查实际写入、错误报告与通知次数。
- 导出复用列表筛选和数据范围，核对字段白名单与公式注入防护。创建、执行和下载分别验证授权。任务与资源归属不符、会话失效时拒绝签发。模拟上传后确认丢失，检查重投不会误删已发布对象或重复通知。

## 验证

用 `pnpm test apps/api/src/features/imports/transfer-formats.test.ts` 检查格式目录和组件组合。按改动选择对应领域的 `service.test.ts`、`transfer.integration.test.ts` 或 `worker-fault.integration.test.ts`。按[测试指南](../../../docs/testing.md)核对所需服务与跳过项。真实链路验收要下载并解析产物，核对行数、列值和归属。
