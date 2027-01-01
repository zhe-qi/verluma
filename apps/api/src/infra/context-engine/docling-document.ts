import { hash } from 'node:crypto'

import { z } from 'zod'

import type { ContextSourceMap } from '@verluma/contract'

import { checkedSource, lineCount } from './chunking.ts'
import { officeIndex } from './docling-office.ts'

export const media = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpeg: 'image/jpeg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
export type Format = keyof typeof media
type Region = ContextSourceMap['regions'][number]

function ensure(value: unknown): asserts value {
  if (!value) {
    throw new Error('文档内容或原件定位不完整')
  }
}

function dimensions(format: 'png' | 'jpeg', bytes: Buffer) {
  if (format === 'png') {
    ensure(bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452')
    ensure(bytes.subarray(-8).toString('hex') === '49454e44ae426082' && !bytes.includes('acTL'))
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] as const
  }
  ensure(bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9)
  for (let at = 2; at < bytes.length;) {
    const marker = bytes.readUInt16BE(at)
    if (marker === 0xffc0 || marker === 0xffc2) {
      return [bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)] as const
    }
    ensure(marker >= 0xff00 && marker !== 0xffda)
    at += 2 + bytes.readUInt16BE(at + 2)
  }
  throw new Error('图片尺寸无效')
}

function checkPdf(input: Buffer) {
  // 首期只放行显式单层页树，交叉检查根计数、子引用与独立页对象，不能只相信远端返回的页数。
  const pdf = input.toString('latin1')
  ensure(pdf.startsWith('%PDF-') && pdf.trimEnd().endsWith('%%EOF'))
  ensure(!/\/(?:Encrypt|ObjStm|Prev)\b/u.test(pdf))
  const trees = [...pdf.matchAll(/\/Type\s*\/Pages\b/gu).take(2)]
  const leaves = [...pdf.matchAll(/\/Type\s*\/Page\b/gu).take(257)]
  const counts = [...pdf.matchAll(/\/Count\s+(\d+)\b/gu).take(2)]
  const kids = [...pdf.matchAll(/\/Kids\s*\[([^[\]]*)\]/gu).take(2)]
  const count = Number(counts[0]?.[1])
  ensure(trees.length === 1 && counts.length === 1 && kids.length === 1)
  ensure(count > 0 && count <= 256 && leaves.length === count)
  const refs = kids[0]![1]!.trim().split(/\s+/u, 769)
  ensure(refs.length === count * 3)
  const ids = new Set<string>()
  for (let i = 0; i < refs.length; i += 3) {
    ensure(/^[1-9]\d*$/u.test(refs[i]!) && refs[i + 1] === '0' && refs[i + 2] === 'R')
    ids.add(refs[i]!)
  }
  ensure(ids.size === count)
  // 仅在明确无图像且内容流未压缩的原生文本中关闭 OCR。其余按可能识别过的内容整件复核。
  const native = /\bBT\b/u.test(pdf) && !/\bBI\b|\/(?:Image|Filter)\b/u.test(pdf)
  return { count, native }
}

export function inspect(format: Format, bytes: Buffer) {
  ensure(bytes.length > 0 && bytes.length <= 16 * 1024 * 1024)
  const office = format === 'docx' || format === 'pptx' ? officeIndex(format, bytes) : undefined
  const pdf = format === 'pdf' ? checkPdf(bytes) : undefined
  const pages = office?.pages ?? pdf?.count ?? 1
  let ratio: number | undefined
  if (format === 'png' || format === 'jpeg') {
    const [width, height] = dimensions(format, bytes)
    ensure(width && height && Math.max(width, height) <= 12_000 && width * height <= 16_000_000)
    ratio = width / height
  }
  return {
    format,
    pages,
    office,
    ratio,
    native: pdf?.native,
    digest: hash('sha256', bytes, 'buffer').readBigUInt64BE(24),
  }
}

const index = z.int().nonnegative()
const ref = z.object({ $ref: z.string() })
const node = z.object({ self_ref: z.string(), children: z.array(ref), parent: ref.nullish() })
const position = z.object({
  page_no: z.int().positive(),
  bbox: z.object({
    l: z.number(),
    r: z.number(),
    t: z.number(),
    b: z.number(),
    coord_origin: z.enum(['TOPLEFT', 'BOTTOMLEFT']),
  }),
  charspan: z.tuple([index, index]),
})
const item = node.extend({ label: z.string(), prov: z.array(position).max(1).default([]) })
const cell = z.object({
  text: z.string(),
  start_row_offset_idx: index,
  end_row_offset_idx: index,
  start_col_offset_idx: index,
  end_col_offset_idx: index,
})
const table = z.object({
  num_rows: z.int().positive(),
  num_cols: z.int().positive(),
  table_cells: z.array(cell),
})
const empty = z.array(z.never()).default([])
const document = z.object({
  schema_name: z.literal('DoclingDocument'),
  version: z.string().regex(/^1\.\d+\.\d+$/u),
  origin: z.object({ binary_hash: z.bigint(), mimetype: z.string() }),
  body: node,
  furniture: node.optional(),
  groups: z.array(node),
  texts: z.array(item.extend({ text: z.string() })),
  tables: z.array(item.extend({ data: table })),
  pictures: empty,
  key_value_items: empty,
  form_items: empty,
  field_regions: empty,
  field_items: empty,
  pages: z.record(
    z.string(),
    z.object({
      page_no: z.int().positive(),
      size: z.object({ width: z.number().positive(), height: z.number().positive() }),
    }),
  ),
})
const response = z.object({
  status: z.literal('success'),
  errors: z.array(z.never()),
  document: z.object({ json_content: document }),
})

function rows(data: z.infer<typeof table>) {
  ensure(
    data.num_rows * data.num_cols === data.table_cells.length && data.table_cells.length <= 65_536,
  )
  const result = Array.from({ length: data.num_rows }, (): string[] => [])
  for (const c of data.table_cells) {
    const row = result[c.start_row_offset_idx]
    const column = c.start_col_offset_idx
    ensure(row && column < data.num_cols && row[column] === undefined)
    ensure(
      c.end_row_offset_idx === c.start_row_offset_idx + 1 && c.end_col_offset_idx === column + 1,
    )
    row[column] = c.text.trim()
  }
  return result
}

function role(label: string): Region['role'] {
  switch (label) {
    case 'title':
    case 'section_header':
      return 'heading'
    case 'caption':
      return 'caption'
    case 'footnote':
      return 'footnote'
    case 'table':
      return 'table'
    default:
      return 'paragraph'
  }
}

function rectangle(prov: z.infer<typeof position>, doc: z.infer<typeof document>) {
  const { l, r, t, b, coord_origin } = prov.bbox
  const { width, height } = doc.pages[String(prov.page_no)]!.size
  const bottom = coord_origin === 'BOTTOMLEFT'
  return [
    l / width,
    (bottom ? height - t : t) / height,
    r / width,
    (bottom ? height - b : b) / height,
  ] as const
}

export function convertDocument(
  json: string,
  original: ReturnType<typeof inspect>,
  version: string,
  ocr: boolean,
) {
  // Docling 用 SHA-256 低 64 位关联来源。直接读 JSON 整数字面量，避免经浮点数丢位。
  const value: unknown = JSON.parse(
    json,
    (key: string, v: unknown, context?: { source?: string }) => {
      if (key !== 'binary_hash') {
        return v
      }
      ensure(typeof v === 'number' && context?.source && /^\d{1,20}$/u.test(context.source))
      return BigInt(context.source)
    },
  )
  const doc = response.parse(value).document.json_content
  const { office, format, pages } = original
  // 标准阅读顺序模型也可能将图片来源声明为 PDF。原始图片头、摘要、页数和宽高比仍须匹配。
  const mime = doc.origin.mimetype
  ensure(
    doc.origin.binary_hash === original.digest &&
      (mime === media[format] || (original.ratio !== undefined && mime === media.pdf)),
  )
  if (original.ratio !== undefined) {
    const size = doc.pages['1']?.size
    ensure(size && Math.abs(size.width / size.height / original.ratio - 1) < 0.01)
  }
  ensure(Object.keys(doc.pages).length === pages)
  for (let i = 1; i <= pages; i++) {
    ensure(doc.pages[String(i)]?.page_no === i)
  }
  const seen = new Set<string>()
  const covered = new Set<number>()
  const regions: Region[] = []
  const parts: string[] = []
  let line = 1
  function emit(text: string, region: Region) {
    const part = text.replaceAll(/\r\n?/gu, '\n')
    ensure(part.trim() && parts.length < 65_536)
    const lastLine = line + lineCount(part) - 1
    regions.push({ ...region, firstLine: line, lastLine })
    parts.push(part)
    line = lastLine + 1
  }
  function walk(parent: z.infer<typeof node>, depth: number) {
    ensure(depth <= 64)
    for (const { $ref } of parent.children) {
      ensure(!seen.has($ref))
      seen.add($ref)
      const match = /^#\/(texts|groups|tables)\/(0|[1-9]\d*)$/u.exec($ref)
      ensure(match)
      const index = Number(match[2])
      if (match[1] === 'groups') {
        const group = doc.groups[index]
        ensure(group && group.self_ref === $ref && group.parent?.$ref === parent.self_ref)
        walk(group, depth + 1)
        continue
      }
      const child = match[1] === 'texts' ? doc.texts[index] : doc.tables[index]
      ensure(child && child.self_ref === $ref && child.parent?.$ref === parent.self_ref)

      const prov = child.prov[0]
      const page = prov?.page_no ?? 0
      if (format !== 'docx') {
        ensure(prov && page <= pages)
        covered.add(page)
        if ('text' in child) {
          ensure(prov.charspan[0] === 0 && prov.charspan[1] === Array.from(child.text).length)
        }
      }
      const text = 'text' in child ? child.text.trim() : rows(child.data)
      const base = { firstLine: line, lastLine: line, role: role(child.label) }
      const region: Region = office
        ? { ...base, ...office.take(format === 'docx' ? 0 : page, text) }
        : {
            ...base,
            kind: 'page',
            page,
            box: [...rectangle(prov!, doc)],
            method: ocr ? 'ocr' : 'native',
            reviewRequired: ocr,
          }
      if (typeof text === 'string') {
        emit(text, region)
      } else {
        ensure(child.label === 'table')
        for (const [row, cells] of text.entries()) {
          const body = cells
            .map((c) => (/["\t\n\r]/u.test(c) ? '"' + c.replaceAll('"', '""') + '"' : c))
            .join('\t')
          emit(body, region.kind === 'page' ? region : { ...region, tableRow: row + 1 })
        }
      }
      walk(child, depth + 1)
    }
  }
  ensure(doc.body.self_ref === '#/body' && !doc.furniture?.children.length)
  walk(doc.body, 0)
  ensure(seen.size === doc.groups.length + doc.texts.length + doc.tables.length)
  ensure(covered.size === pages && (!office || office.complete()))
  return checkedSource(format, parts.join('\n'), {
    version: 1,
    format,
    parserVersion: 'docling-v1-' + version,
    reviewRequired: ocr,
    regions,
  })
}
