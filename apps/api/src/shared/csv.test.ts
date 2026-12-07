import { describe, expect, it } from 'vitest'

import { buildUtf8BomCsv } from './csv.ts'

describe('CSV 编码', () => {
  it('中和表头与数据的公式，以 UTF-8 BOM 和 CRLF 输出', () => {
    const bytes = buildUtf8BomCsv(
      ['=标题', '空白前缀', '正数', '负数', '缺省值', '布尔值', '大整数'],
      [['+SUM(1,2)', '\t @危险', 12, -3, null, true, 4n]],
    )
    expect(bytes.slice(0, 3)).toEqual(Uint8Array.of(0xef, 0xbb, 0xbf))
    expect(new TextDecoder().decode(bytes)).toBe(
      "'=标题,空白前缀,正数,负数,缺省值,布尔值,大整数\r\n\"'+SUM(1,2)\",'\t @危险,12,'-3,,true,4\r\n",
    )
  })

  it('保留字段内的逗号、双引号和换行', () => {
    const bytes = buildUtf8BomCsv(['说明'], [['第一行,"引号"\n第二行']])
    expect(new TextDecoder().decode(bytes)).toBe('说明\r\n"第一行,""引号""\n第二行"\r\n')
  })
})
