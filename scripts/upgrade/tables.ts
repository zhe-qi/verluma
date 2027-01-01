import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { readProjectLock } from './upgrade-catalog.ts'

// 可在新版模板仓针对旧派生项目运行。只检查原清单和工程内文件，不加载配置或执行旧程序。
export function tableUpgrade(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { project: { type: 'string' }, tables: { type: 'string' }, json: { type: 'boolean' } },
  })
  const root = resolve(values.project ?? '.')
  const { lock } = readProjectLock(root)
  const installed = new Set(lock.modules)
  const present = (path: string) =>
    statSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true
  const engines = ['csv', 'excelize']
  const requested = values.tables === 'none' ? [] : values.tables?.split(',').map((id) => id.trim())
  if (requested?.some((id) => !engines.includes(id))) {
    throw new Error('请使用 --tables csv、excelize、csv,excelize 或 none')
  }
  const selected = engines.filter((id) => requested?.includes(id))
  const center = installed.has('imports') || installed.has('exports')
  const context = installed.has('context-engine')
  const legacy =
    !present('apps/api/src/composition/table-components.gen.ts') &&
    !engines.some((id) => installed.has(id))
  const platform = process.platform + '-' + process.arch
  const exe = 'verluma-excelize' + (process.platform === 'win32' ? '.exe' : '')
  const assets = engines
    .filter((id) => installed.has(id) || selected.includes(id) || (legacy && center))
    .map((id) => {
      const files =
        id === 'csv'
          ? ['libs/csv/dist/csv-worker.mjs', 'libs/csv/dist/csv.wasm']
          : ['libs/excelize/bin/' + platform + '/' + exe]
      const source = present('libs/' + id + '/package.json')
      const missing = files.filter((file) => !present(file))
      return {
        id,
        source,
        missing,
        declared: installed.has(id),
        inferred: legacy && center && (source || missing.length < files.length),
      }
    })
  const previous = assets
    .filter((entry) => entry.declared || entry.inferred)
    .map((entry) => entry.id)
  const warnings: string[] = []
  if (installed.has('imports') !== installed.has('exports')) {
    warnings.push('导入导出清单不完整，请核对 imports 和 exports。')
  }
  if (legacy && context) {
    warnings.push(
      '知识库旧版内置 CSV 和 Python 表格解析将停用。需要时显式选择 csv 或 excelize，CONTEXT_PARSER 不会转换为 Docling 地址。',
    )
  }
  if (center && !selected.length && (legacy || !previous.length || requested)) {
    warnings.push('保留导入导出中心须用 --tables 显式确认至少一个组件。')
  }
  if (legacy || requested) {
    warnings.push(
      '切换前请暂停或排空旧解析、导入和导出任务，核对待处理任务后同步升级 API、Worker 与组件产物。',
    )
  }
  const result = {
    legacy,
    center,
    context,
    platform,
    assets,
    previous,
    proposed: requested ? selected : null,
    added: requested ? selected.filter((id) => !previous.includes(id)) : [],
    removed: requested ? previous.filter((id) => !selected.includes(id)) : [],
    warnings,
    note: '仅检查工程内当前平台文件，不代表外部部署资产或协议可用性。未修改项目。',
  }
  console.log(JSON.stringify(result, null, values.json ? undefined : 2))
}
