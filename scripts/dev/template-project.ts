/** 上游内容经过与创建工程时相同的改写，才能与派生项目做三方合并。 */
export function projectTemplateFile(path: string, content: Buffer, selected: ReadonlySet<string>) {
  switch (path) {
    case 'package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (!selected.has('ai')) {
        delete pkg.scripts['ai:eval']
      }
      delete pkg.scripts.template
      delete pkg.scripts['template:check']
      delete pkg.scripts['test:scope']
      pkg.scripts['check:ci'] = pkg.scripts['check:ci'].replace(' && pnpm template:check', '')
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'README.md':
    case 'README.en.md':
      return Buffer.from(
        content
          .toString('utf8')
          .replace(/<!-- template:start -->[\s\S]*?<!-- template:end -->\n\n/, ''),
      )
    default:
      return content
  }
}
