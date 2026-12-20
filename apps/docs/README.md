# Verluma 文档站

要改[在线文档](https://zheqi.mom/docs)中的一页，先在 `content/docs/` 下按网址找同名的 `.mdx` 文件。例如 `/docs/quickstart` 对应 [quickstart.mdx](content/docs/quickstart.mdx)，`/docs` 对应 [index.mdx](content/docs/index.mdx)。技术专栏放在 `content/blog/`。

本站使用 TanStack Start 和 Fumadocs。它有独立的 `pnpm-workspace.yaml` 和锁文件，在仓库根目录装过依赖也要在这里单独安装。生成派生工程时不会复制本站。

## 本地开发

使用 Node.js 26 和 pnpm 12.30.1，从仓库根目录进入文档站。

```bash
cd apps/docs
pnpm install --frozen-lockfile
pnpm dev
```

打开 Vite 输出的地址，默认是 `http://localhost:3000`。如果 API 已经占用了这个端口，改用 `pnpm dev --port 3001`。

## 修改和验证

在页首填写 `title`、`description` 和图标。页面会自动显示标题和摘要，正文从二级标题开始。添加新页时，还要在 [meta.json](content/docs/meta.json) 里安排它在侧栏中的位置。写法见 Fumadocs 的 [MDX 语法](https://www.fumadocs.dev/docs/tanstack-start/markdown)和[页面组织约定](https://www.fumadocs.dev/docs/tanstack-start/page-conventions)。

改过标题时，记得检查其他页面指向这一节的链接。先在仓库根目录运行 `pnpm agent:check`，它会核对指南中的本地页面和章节。再回到 `apps/docs/` 执行以下命令，首次构建会生成路由和内容索引。

```bash
pnpm build
pnpm types:check
pnpm preview
```

在预览里从侧栏进入你改过的页面，确认标题、代码块和跨页链接都指向预期内容。
