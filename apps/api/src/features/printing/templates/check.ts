import process from 'node:process'

import { createTypstCompiler } from '@verluma/typst'

import { readPrintingTemplate, templates } from './catalog.ts'

// 保留独立的镜像自检入口，断网运行时也能检测资源缺失、摘要漂移、路径或权限错误。
export { createTypstCompiler, readPrintingTemplate }

if (import.meta.main) {
  await Promise.all(Object.keys(templates).map(readPrintingTemplate))
  const compiler = createTypstCompiler()
  try {
    const pdf = await compiler.compile({
      template: await readPrintingTemplate('dict-items'),
      data: {
        name: '打印自检',
        code: 'printing',
        status: 'active',
        items: [{ value: 'ok', label: '简体中文', status: 'active' }],
      },
    })
    process.stdout.write(`已校验打印模板，中文 PDF 共 ${pdf.length} 字节\n`)
  } finally {
    await compiler.close()
  }
}
