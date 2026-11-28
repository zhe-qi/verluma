# Agent 接入

## A2A 字典导出

访问 `GET /.well-known/agent-card.json` 获取 Agent Card。卡片使用 `APP_PUBLIC_URL` 声明 A2A 1.0 的 HTTP+JSON 地址，默认路径为 `/api/a2a`。

独立部署 Worker 时，API 和 Worker 使用同一版本，以便 Worker 注册 A2A 导出任务。

调用使用现有 Better Auth Bearer 会话。提交需要 `export:create`、`export:read` 和 `dict:read`，查询需要 `export:read` 和 `dict:read`，调用者只能访问自己通过 A2A 发起的任务。

向 `POST /api/a2a/message:send` 发送请求。请求头为 `Content-Type: application/a2a+json`、`A2A-Version: 1.0` 和 `Authorization: Bearer <token>`。

```json
{
  "message": {
    "messageId": "dict-export-001",
    "role": "ROLE_USER",
    "parts": [{ "data": { "action": "export-dicts-csv" } }]
  }
}
```

- 从响应取得 `task.id`，用 `GET /api/a2a/tasks/{id}` 轮询。状态为 `TASK_STATE_SUBMITTED`、`TASK_STATE_WORKING`、`TASK_STATE_COMPLETED` 或 `TASK_STATE_FAILED`。完成时从 `artifacts[].parts[].url` 下载 CSV，链接过期后可重新查询。
- 用 `GET /api/a2a/tasks?pageSize=20` 查看任务。用 `nextPageToken` 分页，按需使用 `status`、`contextId`、`statusTimestampAfter` 或 `includeArtifacts=true`。
- 同一账号可在 24 小时内用同一 `messageId` 重放提交并取得原任务 ID。收到 `409` 表示首次提交仍在处理，可稍后用同一 ID 重试。
- 字典导出采用轮询，取消请求会返回 `TASK_NOT_CANCELABLE`。当前技能一次提交即可启动，无需补充消息。

## MCP Elicitation

调用 `/api/mcp` 上的 `dicts_getByCode` 时，可以直接提供 `arguments.code`。使用 MCP `2026-07-28` 且声明 `elicitation.form` 的宿主若省略编码，会收到 `input_required`，并把表单答案放在重试请求的 `inputResponses.dictCode` 中。查询沿用原工具对已启用公开字典的限制。旧协议或未声明表单能力时，请直接传入编码。
