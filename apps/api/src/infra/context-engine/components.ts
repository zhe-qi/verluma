import type { ContextFileFormat } from '@verluma/contract'

import type { TableComponents, TablePool } from '../table-components.ts'
import type { ContextParser } from './parse.ts'

const documentFormats = new Set<ContextFileFormat>(['pdf', 'docx', 'pptx', 'png', 'jpeg'])

export async function openParsers(components: TableComponents, documents?: ContextParser) {
  const { csv, xlsx } = components
  let pool: TablePool | undefined
  let excel = false
  let next = 0
  let running: Promise<void> | undefined
  async function probe() {
    if (!pool && csv) {
      pool = await csv.open(1).then(
        (opened) => opened,
        () => undefined,
      )
    }
    if (xlsx) {
      excel = await xlsx.check(AbortSignal.timeout(3000)).then(
        () => true,
        () => false,
      )
    }
    next = performance.now() + 30_000
  }
  await probe()

  function formats() {
    const supported: ContextFileFormat[] = []
    if (pool) {
      supported.push('csv')
    }
    if (excel) {
      supported.push('xlsx')
    }
    return supported.concat(documents?.formats.filter((f) => documentFormats.has(f)) ?? [])
  }
  const parser: ContextParser = {
    get formats() {
      return formats()
    },
    async refresh(signal, requested) {
      signal.throwIfAborted()
      if (!requested || requested === 'xlsx' || requested === 'csv') {
        if (performance.now() >= next) {
          running ??= probe().finally(() => {
            running = undefined
          })
          await running
        }
      }
      if (!requested || documentFormats.has(requested)) {
        await documents?.refresh?.(signal, requested)
      }
      signal.throwIfAborted()
      return formats()
    },
    async parse(format, bytes, signal) {
      signal.throwIfAborted()
      if (documents && documentFormats.has(format)) {
        return documents.parse(format, bytes, signal)
      }
      const convert =
        format === 'csv' ? pool?.parse : format === 'xlsx' && excel ? xlsx?.parse : undefined
      if (!convert) {
        throw new Error('缺少表格解析组件')
      }
      return convert(bytes, signal)
    },
  }
  return {
    parser,
    close: async () => {
      await running
      await pool?.close()
    },
  }
}
