# MCP Apps 与 WebMCP

## 在 MCP 宿主中查询公开字典

将 `/api/mcp` 作为 Streamable HTTP 端点连接到支持 MCP Apps 的宿主。调用 `dicts_getByCode`，参数为 `{"code":"record_status"}`。安装了基础种子的环境会显示「通用启停状态」卡片。输入其他公开字典编码后点击「查询」，卡片通过宿主调用同一个工具，并随宿主切换明暗主题。

`tools/list` 通过 `_meta.ui.resourceUri` 指向 `ui://verluma/public-dict.html`。宿主用 `resources/read` 读取 `text/html;profile=mcp-app` 资源。普通 MCP 客户端可直接读取原有文本和结构化结果。公开接口的字典启用与公开规则同样适用于卡片内的查询。

## 在浏览器中操作字典管理

使用启用了 WebMCP 的浏览器，登录管理台并进入「字典管理」。页面需要运行在安全上下文（例如 HTTPS 或本地回环地址），浏览器需要提供 `document.modelContext`。本地调试可在可用的 Chromium 版本中启用 `chrome://flags/#enable-webmcp-testing` 或 `edge://flags/#enable-webmcp-testing`。启用后可通过浏览器代理或工具检查器发现当前页面的工具。参见 [Chrome WebMCP 指南](https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/webmcp)。

| 工具           | 示例输入                                       | 效果                                                     |
| -------------- | ---------------------------------------------- | -------------------------------------------------------- |
| `filter_dicts` | `{"keyword":"record_status"}`                  | 将关键词填入当前搜索框，回到第一页。传 `{}` 清空关键词。 |
| `prepare_dict` | `{"code":"payment_channel","name":"支付渠道"}` | 预填新建字典表单。用户检查后点击「保存」提交。           |

工具入参由 `@verluma/contract` 的 Zod Schema 派生。筛选需要 `dict:read`，预填还需要 `dict:write`。离开字典页时撤销注册。实际查询与保存沿用现有 oRPC 请求和服务端权限检查。
