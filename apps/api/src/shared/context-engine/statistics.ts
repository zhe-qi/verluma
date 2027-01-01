import { parse } from 'csv-parse/sync'
import * as BigDecimal from 'effect/BigDecimal'

import type { ContextAssessment, ContextAssessmentInput } from '@verluma/contract'

type Calculation = NonNullable<ContextAssessment['calculation']>
type Enumeration = NonNullable<ContextAssessment['enumeration']>
type Measure = NonNullable<ContextAssessmentInput['measure']>
type Selection = NonNullable<ContextAssessmentInput['selection']>
type Evidence = ContextAssessment['evidence']
const maxBytes = 1_048_576

interface RecordRow {
  evidenceId: string
  sheet: string
  row: number
  values: string[]
  offset: number
  lastLine: number
  raw: Buffer
}

interface DocumentRows {
  revision: string
  format: 'csv' | 'xlsx'
  lines: Map<number, RecordRow>
}

// 每个定位都是完整的原生 CSV 或制表符转义的工作表行。解析器按消费的原始字节报告
// 记录终点，含引号的换行不另起一行。父块、离散表头和后到的分片可重叠，不能互相改写。
function records(evidence: Evidence) {
  const documents = new Map<string, DocumentRows>()
  let totalBytes = 0
  let cells = 0
  for (const { id, item, background } of evidence) {
    if (
      background ||
      item.source !== 'document' ||
      item.precision !== 'exact' ||
      item.reviewRequired ||
      !item.documentKey ||
      !item.locations.length
    ) {
      return undefined
    }
    const bytes = Buffer.from(item.text)
    totalBytes += bytes.length
    if (totalBytes > maxBytes) {
      return undefined
    }
    let cursor = 0
    for (const { source, range, kind } of item.locations) {
      if (
        kind !== 'cells' ||
        !range ||
        !source ||
        source.reviewRequired ||
        (source.format !== 'csv' && source.format !== 'xlsx')
      ) {
        return undefined
      }
      const doc: DocumentRows = documents.get(item.documentKey) ?? {
        revision: item.revision,
        format: source.format,
        lines: new Map(),
      }
      if (doc.revision !== item.revision || doc.format !== source.format) {
        return undefined
      }
      documents.set(item.documentKey, doc)
      const end = cursor + (range.toByte - range.fromByte)
      if (end <= cursor || end > bytes.length || (end !== bytes.length && bytes[end] !== 10)) {
        return undefined
      }
      const fragment = bytes.subarray(cursor, end)
      let line = range.first
      let start = 0
      let index = 0
      parse(fragment, {
        delimiter: source.format === 'csv' ? ',' : '\t',
        bom: source.format === 'csv' && range.fromByte === 0,
        record_delimiter: ['\r\n', '\n'],
        // 工作表之间可有不同列数，同一张表的每行均须与其表头等宽。
        relax_column_count: true,
        max_record_size: maxBytes,
        cast(value, field) {
          if (++cells > 500_000 || field.index >= 16_384) {
            throw new Error('表格规模超限')
          }
          return value
        },
        on_record(values: string[], info) {
          const region = source.regions[index++]
          const first = line
          for (let i = start; i < info.bytes - 1; i++) {
            if (fragment[i] === 10) {
              line++
            }
          }
          if (
            !region ||
            region.kind !== 'cells' ||
            region.role !== 'table' ||
            region.reviewRequired ||
            region.firstLine !== first ||
            region.lastLine !== line ||
            region.startRow !== region.endRow ||
            region.startColumn !== 1 ||
            region.endColumn !== values.length ||
            info.bytes <= start ||
            info.bytes > fragment.length
          ) {
            throw new Error('表格定位与原始记录不匹配')
          }
          const { sheet, startRow: row } = region
          const offset = range.fromByte + start
          const raw = fragment.subarray(start, info.bytes)
          const old = doc.lines.get(first)
          if (!old) {
            doc.lines.set(first, {
              evidenceId: id,
              sheet,
              row,
              values,
              offset,
              raw,
              lastLine: line,
            })
          } else if (
            old.sheet !== sheet ||
            old.row !== row ||
            old.offset !== offset ||
            !old.raw.equals(raw)
          ) {
            throw new Error('同一原文位置含有不同记录')
          }
          start = info.bytes
          line++
          return null
        },
      })
      if (index !== source.regions.length || start !== fragment.length || line - 1 !== range.last) {
        return undefined
      }
      cursor = end + 1
    }
    if (cursor !== bytes.length + 1) {
      return undefined
    }
  }
  const sheets: RecordRow[][] = []
  for (const { lines, format } of documents.values()) {
    const seen = new Set<string>()
    let current: RecordRow[] = []
    let line = 1
    let offset = 0
    // 证据可能按相关性排列。先按原文顺序还原每个文档，再分别验证每张工作表。
    for (const [first, record] of [...lines].sort(([a], [b]) => a - b)) {
      if (first !== line || record.offset !== offset) {
        return undefined
      }
      line = record.lastLine + 1
      offset = record.raw.at(-1) === 10 ? offset + record.raw.length : -1
      if (record.sheet !== current[0]?.sheet) {
        if (seen.has(record.sheet) || (format === 'csv' && seen.size)) {
          return undefined
        }
        seen.add(record.sheet)
        current = []
        sheets.push(current)
      }
      // XLSX 的合并格和未填单元格都可能显示为空，禁止跨行填充或猜测归属。
      if (
        record.row !== current.length + 1 ||
        (format === 'xlsx' && record.values.some((v) => !v.trim()))
      ) {
        return undefined
      }
      current.push(record)
    }
  }
  return sheets
}

// 不转换计量单位。优先接受显式括号，紧连列名的单位必须完整匹配最长已知后缀。
const classifiers = new Set(
  '件 个 只 本 套 辆 台 张 票 份 项 家 部 人 批 块 箱 页 杯 袋 双 对 组 座 架 支 户 辆次 人次 次'.split(
    ' ',
  ),
)
const units = [
  ...'千克 公斤 克 吨 毫克 微克 毫米 厘米 分米 米 千米 公里 微米 纳米 升 毫升'.split(' '),
  ...'秒 毫秒 秒钟 分钟 小时 天 周 个月 年 千瓦时 兆瓦时 瓦时 千瓦 瓦 摄氏度 %'.split(' '),
  ...'字节 千字节 兆字节 吉字节 元 万元 千元 百万元 亿元 美元'.split(' '),
  ...'港元 日元 韩元 澳元 加元 欧元 新台币 新加坡元 新西兰元 澳门元'.split(' '),
  ...['米', '分米', '厘米', '毫米', '千米', '公里'].flatMap((u) => ['平方' + u, '立方' + u]),
  ...Array.from(classifiers, (u) => u + '数'),
].sort((a, b) => b.length - a.length)
function declared(name: string, { column, unit, operation }: Measure) {
  // 只有原串已完全对应时才剥去周边空白来辨认单位，不把带空格的列当成另一列。
  const title = name === column ? name.trim() : name
  if (operation === 'count') {
    // 价格或数量恰好互异也不能据此推断实物数。实物口径只接受明确的标识列。
    return (
      name === column &&
      (unit === '行' ||
        unit === '条' ||
        (classifiers.has(unit) &&
          /(?:编号|编码|条码|代码|序列号|标识符?|ID|Id|Code|Key|(?:^|[_ -])(?:id|uuid|key|code|sku))$/u.test(
            title,
          )))
    )
  }
  if (/[()（）]/u.test(title)) {
    const suffix = /^([^()（）]+)(?:\(([^()（）]+)\)|（([^()（）]+)）)$/u.exec(title)
    return (
      !!suffix && (suffix[2] ?? suffix[3]) === unit && (suffix[1] === column || name === column)
    )
  }
  const label = units.find((candidate) => title.endsWith(candidate))
  const stem = label && title.slice(0, -label.length)
  if (!label || !stem || /[千百十万亿兆微纳毫分厘美欧英日港加澳韩台纽新]$/u.test(stem)) {
    return false
  }
  return name === column && label.replace(/数$/u, '') === unit
}

function nonDetail(value: string) {
  const clean = value.normalize('NFKC').trim().replaceAll(/\s+/gu, '')
  return (
    /^[=@+]|^-(?!\d+(?:\.\d+)?$)|^#(?:N\/A|VALUE!|REF!|DIV\/0!|NUM!|NAME\?|NULL!)$/iu.test(clean) ||
    /^(?:累计|总结|备注|说明:|附注|注[:\d]|脚注|单位:|notes?:|units?:|[*†‡])/iu.test(clean) ||
    /^(?:合计|汇总|总计|小计)|(?:合计|汇总|总计|小计)(?:$|[:(\d])|^(?:sub|grand)?total(?:$|[:(])/iu.test(
      clean,
    )
  )
}

function selectRows(evidence: Evidence, request: Measure | Selection) {
  const sheets = records(evidence)
  if (!sheets?.length) {
    return undefined
  }
  const measure = 'operation' in request ? request : undefined
  const { filter } = request
  const inputs: (Calculation['inputs'][number] & { column: number })[] = []
  let denominator = 0
  let bytes = 0
  for (const [header, ...data] of sheets) {
    if (!header || (measure && !data.length)) {
      return undefined
    }
    const names = header.values
    if (
      new Set(names.map((name) => name.trim())).size !== names.length ||
      names.some((name) => !name.trim())
    ) {
      return undefined
    }
    const match = names.filter((name) =>
      measure ? declared(name, measure) : name === request.column,
    )
    const index = names.indexOf(match[0]!)
    const where = filter ? names.indexOf(filter.column) : -1
    if (match.length !== 1 || (filter && where < 0)) {
      return undefined
    }
    if (
      measure?.operation === 'count' &&
      classifiers.has(measure.unit) &&
      names.some(
        (name) =>
          /(?:数量|总数|数目|quantity|qty)(?:$|[（(])/iu.test(name) ||
          name.endsWith(measure.unit + '数'),
      )
    ) {
      return undefined
    }
    const unitColumns = names.flatMap((name, i) =>
      i !== index &&
      /(?:单位|币种|货币|币别|currency(?:code)?|units?|uom)$/iu.test(
        name.normalize('NFKC').replaceAll(/\s+/gu, ''),
      )
        ? [i]
        : [],
    )
    for (const { evidenceId, sheet, row, values } of data) {
      if (
        ++denominator > 65_536 ||
        values.length !== names.length ||
        values.some(nonDetail) ||
        values.every((v, i) => v.trim() === names[i]!.trim())
      ) {
        return undefined
      }
      const value = values[index]!
      if (
        !value.trim() ||
        (filter && !values[where]!.trim()) ||
        (measure && measure.operation !== 'count' && !/^-?\d{1,24}(?:\.\d{1,12})?$/u.test(value)) ||
        (measure &&
          (measure.operation !== 'count' || classifiers.has(measure.unit)) &&
          unitColumns.some((i) => values[i] !== measure.unit))
      ) {
        return undefined
      }
      if (filter && values[where] !== filter.equals) {
        continue
      }
      // 每个命中都要输出出处，先按下界停掉会被长表名或重复引用放大的明细。
      bytes += Buffer.byteLength(JSON.stringify({ evidenceId, sheet, row }))
      if (bytes > maxBytes) {
        return undefined
      }
      inputs.push({ evidenceId, sheet, row, column: index + 1, value })
    }
  }
  return { inputs, denominator }
}

function calculate(evidence: Evidence, measure: Measure): Calculation | undefined {
  const selected = selectRows(evidence, measure)
  if (!selected) {
    return undefined
  }
  const inputs: Calculation['inputs'] = []
  const counted = new Set<string>()
  let total = BigDecimal.fromBigInt(0n)
  for (const { evidenceId, sheet, row, value } of selected.inputs) {
    // 按实物量词计数时必须能一行对应一个不同标识。重复项应显式改用记录数或业务聚合。
    if (measure.operation === 'count' && classifiers.has(measure.unit)) {
      if (counted.has(value.trim())) {
        return undefined
      }
      counted.add(value.trim())
    }
    inputs.push({ evidenceId, sheet, row, value })
    if (measure.operation !== 'count') {
      total = BigDecimal.sum(total, BigDecimal.fromStringUnsafe(value))
    }
  }
  const denominator = inputs.length
  if (!denominator && measure.operation !== 'count') {
    return undefined
  }
  const size = BigDecimal.fromBigInt(BigInt(denominator))
  const result =
    measure.operation === 'count'
      ? size
      : measure.operation === 'average'
        ? BigDecimal.divideUnsafe(total, size)
        : total
  const rounded = BigDecimal.round(result, { mode: 'half-even', scale: measure.scale })
  // 大整数规范化后可能使用科学计数法，传输时始终保留普通十进制。
  const value = BigDecimal.isInteger(rounded)
    ? String(BigDecimal.scale(rounded, 0).value)
    : BigDecimal.format(rounded)
  return { ...measure, value, inputs, denominator, rounding: 'half-even' }
}

export function calculateRows(evidence: Evidence, measure: Measure) {
  try {
    const result = calculate(evidence, measure)
    return result && Buffer.byteLength(JSON.stringify(result)) <= maxBytes ? result : undefined
  } catch {
    // 拒绝解析不完整的行或损坏的转义，不能把漏项当成缺省零。
    return undefined
  }
}

export function enumerateRows(
  evidence: Evidence,
  selection: Selection,
): ContextAssessment['enumeration'] {
  try {
    const selected = selectRows(evidence, selection)
    if (!selected) {
      return undefined
    }
    const items: Enumeration['items'] = []
    const groups = new Map<string, Enumeration['items'][number]>()
    for (const { value, ...location } of selected.inputs) {
      const prior = groups.get(value)
      if (prior) {
        prior.locations.push(location)
      } else {
        const item = { value, locations: [location] }
        items.push(item)
        if (selection.duplicates === 'distinct') {
          groups.set(value, item)
        }
      }
    }
    const result = {
      ...selection,
      denominator: selected.denominator,
      matched: selected.inputs.length,
      items,
    }
    return Buffer.byteLength(JSON.stringify(result)) <= maxBytes ? result : undefined
  } catch {
    return undefined
  }
}
