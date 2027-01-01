import { z } from 'zod'

import { NonEmptyStringSchema, UuidSchema } from '#core/primitives'

export const ContextFileFormatSchema = z.enum([
  'txt',
  'md',
  'csv',
  'pdf',
  'xlsx',
  'png',
  'jpeg',
  'docx',
  'pptx',
])
export type ContextFileFormat = z.infer<typeof ContextFileFormatSchema>

export const contextDirectBytes = 700 * 1024
const label = NonEmptyStringSchema.max(200).refine(
  (s) => s.isWellFormed() && !s.includes('\0'),
  '名称含无效字符',
)
const sheetName = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => !!s.trim() && s.isWellFormed() && !s.includes('\0'), '工作表名称无效')

// 拒绝空白、非标准填充和非零尾位，避免多种字符串表示同一份原件。
function canonicalBase64(value: string) {
  if (value.length % 4 || value.length > Math.ceil(contextDirectBytes / 3) * 4) {
    return false
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (
    (value.length / 4) * 3 - padding <= contextDirectBytes &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    (padding !== 2 || /[AQgw]==$/.test(value)) &&
    (padding !== 1 || /[AEIMQUYcgkosw048]=$/.test(value))
  )
}

export const ContextFileInputSchema = z.strictObject({
  documentId: UuidSchema,
  requestKey: UuidSchema.meta({ description: '同一次提交重试时沿用的幂等键' }),
  title: label,
  format: ContextFileFormatSchema,
  base64: z
    .string()
    .min(4)
    .max(Math.ceil(contextDirectBytes / 3) * 4)
    .refine(canonicalBase64, '请提供不超过 700 KiB 的原件，使用标准 Base64 编码'),
})
export type ContextFileInput = z.infer<typeof ContextFileInputSchema>

const index = z.int().positive()
const ratio = z.number().min(0).max(1)
const box = z
  .tuple([ratio, ratio, ratio, ratio])
  .refine(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2, '定位矩形无效')
  .meta({ description: '左上为原点的归一化坐标，依次为左、上、右、下' })
const lines = {
  firstLine: index,
  lastLine: index,
  role: z.enum(['heading', 'paragraph', 'caption', 'table', 'footnote', 'figure']).optional(),
  depth: z.int().min(1).max(9).optional(),
  reviewRequired: z.boolean().optional(),
}
const region = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), ...lines }),
  z.strictObject({
    kind: z.literal('page'),
    ...lines,
    page: index,
    box,
    method: z.enum(['native', 'ocr']),
    confidence: ratio.optional(),
  }),
  z.strictObject({
    kind: z.literal('cells'),
    ...lines,
    sheet: sheetName,
    startRow: index,
    endRow: index,
    startColumn: index,
    endColumn: index,
  }),
  z.strictObject({
    kind: z.literal('paragraph'),
    ...lines,
    paragraph: index,
    tableRow: index.optional(),
  }),
  z.strictObject({
    kind: z.literal('slide'),
    ...lines,
    slide: index,
    shape: index,
    tableRow: index.optional(),
  }),
])
type Region = z.infer<typeof region>

function validRegion(format: ContextFileFormat, r: Region): boolean {
  if (r.firstLine > r.lastLine || (r.depth !== undefined && r.role !== 'heading')) {
    return false
  }
  switch (r.kind) {
    case 'text':
      return format === 'txt' || format === 'md'
    case 'page':
      return (
        (format === 'pdf' ||
          ((format === 'png' || format === 'jpeg') && r.page === 1 && r.method === 'ocr')) &&
        (r.method === 'ocr' || r.confidence === undefined)
      )
    case 'cells':
      return (
        (format === 'csv' || format === 'xlsx') &&
        r.startRow <= r.endRow &&
        r.startColumn <= r.endColumn
      )
    case 'paragraph':
      return format === 'docx'
    case 'slide':
      return format === 'pptx'
  }
}

function needsReview(r: Region) {
  return r.reviewRequired === true || (r.kind === 'page' && r.method === 'ocr')
}

const location = {
  format: ContextFileFormatSchema,
  reviewRequired: z.boolean(),
  regions: z.array(region).min(1).max(65_536),
}

// 一张映射覆盖完整的解析正文。引用只投影授权摘录相交的区域，不包含原件、绝对路径或其他页的正文。
export const ContextSourceMapSchema = z
  .strictObject({
    version: z.literal(1),
    parserVersion: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
    ...location,
  })
  .refine(
    ({ format, regions }) =>
      regions.every(
        (r, i) => validRegion(format, r) && r.firstLine === (regions[i - 1]?.lastLine ?? 0) + 1,
      ),
    '原件位置须与类型相符，且连续覆盖解析正文',
  )
export type ContextSourceMap = z.infer<typeof ContextSourceMapSchema>

export const ContextLocationSchema = z
  .strictObject(location)
  .refine(
    ({ format, regions, reviewRequired }) =>
      regions.every(
        (r, i) =>
          validRegion(format, r) &&
          r.firstLine > (regions[i - 1]?.lastLine ?? 0) &&
          (reviewRequired || !needsReview(r)),
      ),
    '原件位置无效或所需复核标志缺失',
  )
export type ContextLocation = z.infer<typeof ContextLocationSchema>

export function locationFor(
  map: ContextSourceMap | null | undefined,
  startLine: number,
  endLine: number,
): ContextLocation | undefined {
  if (!map) {
    return undefined
  }
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    startLine > endLine ||
    endLine > map.regions.at(-1)!.lastLine
  ) {
    throw new Error('引用超出解析正文')
  }
  let left = 0
  let right = map.regions.length
  while (left < right) {
    const middle = (left + right) >>> 1
    if (map.regions[middle]!.lastLine < startLine) {
      left = middle + 1
    } else {
      right = middle
    }
  }
  const regions: Region[] = []
  for (const r of map.regions.slice(left, left + endLine - startLine + 1)) {
    if (r.firstLine > endLine) {
      break
    }
    regions.push({
      ...r,
      firstLine: Math.max(startLine, r.firstLine),
      lastLine: Math.min(endLine, r.lastLine),
    })
  }
  return {
    format: map.format,
    reviewRequired: map.reviewRequired || regions.some(needsReview),
    regions,
  }
}
