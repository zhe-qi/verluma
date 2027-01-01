import { workbook } from '#infra/spreadsheet'

import { parseWorkbook } from './workbook-context.ts'

export const xlsx = { ...workbook, parse: parseWorkbook }
