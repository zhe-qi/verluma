import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { createTypstCompiler } from '@verluma/typst'

import { readPrintingTemplate } from '../templates/catalog.ts'
import { examples, regressions, sample } from './data.ts'

const output = resolve(import.meta.dirname, '../../../../../../output/pdf')
const all = process.argv.includes('--all')
const compiler = createTypstCompiler()

try {
  await mkdir(output, { recursive: true })
  if (all) {
    await mkdir(join(output, 'regressions'), { recursive: true })
  }
  // 逐个处理，避免批量示例竞争同步请求的排队名额。只写入固定的虚构样例。
  const manifest = await Array.fromAsync(
    all ? [...examples, ...regressions] : examples,
    async (name) => {
      const { templateName, ...input } = sample(name)
      const template = await readPrintingTemplate(templateName)
      const pdf = await compiler.compile({ template, ...input })
      const relative = examples.some((example) => example === name) ? name : `regressions/${name}`
      await writeFile(join(output, relative + '.pdf'), pdf)
      process.stdout.write(`${relative}.pdf　${pdf.byteLength} 字节\n`)
      return { name, templateName, relative, data: input.data }
    },
  )
  if (all) {
    await writeFile(join(output, 'regressions', 'samples.json'), JSON.stringify(manifest))
  }
} finally {
  await compiler.close()
}
