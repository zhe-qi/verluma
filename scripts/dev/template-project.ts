// 需改写内容的文件。工作区清单在锁文件收敛后单独投影。
export const projectedFiles = [
  'package.json',
  'AGENTS.md',
  'apps/api/package.json',
  'apps/admin/package.json',
  'README.md',
  'README.en.md',
  'docs/ai-workflow.md',
  'docs/testing.md',
  'llms.txt',
  '.agents/skills/admin-crud-page/SKILL.md',
  '.agents/skills/new-vertical-slice/SKILL.md',
]

/** 上游内容经过与创建工程时相同的改写，才能与派生项目做三方合并。 */
export function projectTemplateFile(path: string, content: Buffer, selected: ReadonlySet<string>) {
  const admin = [
    ...(selected.has('ai') ? [] : ['ai', '@ai-sdk/react', '@shadcn/react', 'streamdown']),
    ...(selected.has('approvals') ? [] : ['@xyflow/react']),
  ]
  const api = selected.has('ai') ? [] : ['ai', '@ai-sdk/openai-compatible']
  switch (path) {
    case 'pnpm-workspace.yaml': {
      const removed = new Set([...admin, ...api])
      let inCatalog = false
      return Buffer.from(
        content
          .toString('utf8')
          .replaceAll('\r\n', '\n')
          .replace(/^# module:([a-z-]+)\n([\s\S]*?)^# endmodule\n?/gm, (_match, id, body) =>
            selected.has(id) ? body : '',
          )
          .split('\n')
          .filter((line) => {
            if (/^[^\s#]/.test(line)) {
              inCatalog = line.trim() === 'catalog:'
            }
            const name = /^  ['"]?([^'": ]+)['"]?: /.exec(line)?.[1]
            return !inCatalog || !name || !removed.has(name)
          })
          .join('\n'),
      )
    }
    case 'apps/admin/package.json':
    case 'apps/api/package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (path === 'apps/api/package.json' && !selected.has('ai')) {
        delete pkg.imports?.['#ai-capabilities']
      }
      for (const dep of path === 'apps/api/package.json' ? api : admin) {
        delete pkg.dependencies?.[dep]
      }
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (!selected.has('ai')) {
        delete pkg.scripts['ai:eval']
      }
      delete pkg.scripts['trial:pg']
      delete pkg.scripts.template
      delete pkg.scripts['template:check']
      delete pkg.scripts['test:scope']
      pkg.scripts['check:ci'] = pkg.scripts['check:ci'].replace(' && pnpm template:check', '')
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'docs/ai-workflow.md':
    case 'docs/testing.md':
    case 'llms.txt':
    case '.agents/skills/new-vertical-slice/SKILL.md':
    case '.agents/skills/admin-crud-page/SKILL.md':
    case 'AGENTS.md':
    case 'README.md':
    case 'README.en.md':
      return Buffer.from(
        content
          .toString('utf8')
          .replaceAll('\r\n', '\n')
          .replace(/<!-- template:start -->[\s\S]*?<!-- template:end -->\n\n?/g, '')
          .replace(
            /<!-- module:([a-z-]+) -->\n([\s\S]*?)<!-- endmodule -->\n?/g,
            (_match, id, body) => (selected.has(id) ? body : ''),
          )
          .split('\n')
          .filter(
            (line) =>
              !line.includes('pnpm test:scope ') &&
              (selected.has('ai') ||
                (!line.includes('extend-ai-capability') &&
                  !/^- \*\*AI (?:助手|assistant)/.test(line))),
          )
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trimEnd() + '\n',
      )
    default:
      return content
  }
}
