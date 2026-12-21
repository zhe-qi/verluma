import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

// 修改正式版式时一起更新修订号、摘要和分页回归。
export const templates = {
  'dict-items': {
    version: 1,
    digest: 'cd33de1813691e13b71e108acf5a9d162a42ce1ce9ee2081e90585b14a73124e',
  },
  assessment: {
    version: 1,
    digest: 'df78c933cced09cf338c1f4927587939ef473686b952b20a2dc825fc0ff7c606',
  },
  report: {
    version: 1,
    digest: '140f6a1f3d64ce89113e8159158488dd8a7cbccaf1211f6328b40ede9f1ebd29',
  },
  issue: { version: 1, digest: '44551e432a78c825b7498ecd91fe7d0bc5b54db3edd2071db6616024fb5c6277' },
  statement: {
    version: 1,
    digest: '9400baad9db6c526d93df6fcc02af00eebc8e307c75c8283c7199a179db32699',
  },
  quotation: {
    version: 1,
    digest: '473b641db9fac2a63aef7876dff1e543583b4ab8137c7a097f20237b97b155e8',
  },
}

export async function readPrintingTemplate(name: string) {
  if (!Object.hasOwn(templates, name)) {
    throw new Error('未登记的打印模板')
  }
  const entry = templates[name as keyof typeof templates]
  const dir =
    basename(import.meta.dirname) === 'templates'
      ? import.meta.dirname
      : join(import.meta.dirname, 'printing')
  const source = (await readFile(join(dir, name + '.typ'), 'utf8')).replaceAll('\r\n', '\n')
  if (hash('sha256', source) !== entry.digest) {
    throw new Error('打印模板版本不匹配')
  }
  return source
}
