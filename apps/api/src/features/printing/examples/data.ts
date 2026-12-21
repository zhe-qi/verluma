import * as BigDecimal from 'effect/BigDecimal'

import { centsToDecimal } from '@verluma/contract/primitives'

import { quotationCodes } from './codes.ts'
import { learningReport } from './report.ts'

// 数量为整数，单价取业务核定的最小货币单位。这里的全部商品和交易都为虚构样本。
const products = [
  ['精密直线轴承', 'Linear bearing', 'LM20UU', 20, 4850],
  ['气动电磁阀', 'Solenoid valve', '4V210-08', 12, 12500],
  [
    '耐高温不锈钢快速接头（加长型，含氟橡胶密封圈）',
    'Stainless push-in fitting with seal',
    'PC10-02',
    30,
    3600,
  ],
  ['双轴气缸', 'Twin-rod cylinder', 'TN25-100', 8, 48000],
  ['光电传感器', 'Photoelectric sensor', 'E3Z-D61', 20, 6500],
  ['柔性联轴器', 'Flexible coupling', 'D25-L30', 10, 9134],
  ['导轨滑块', 'Guide block', 'HGH20CA', 4, 10000],
] as const

const parties = { seller: '澄江精工有限公司', customer: '明川装备有限公司' }

// 人民币样例范围为零至 99999999.99 元，不代表其他币种的票据书写规则。
export function uppercaseCny(cents: number) {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= 10_000_000_000) {
    throw new RangeError('人民币样例金额超出范围')
  }
  const digits = '零壹贰叁肆伍陆柒捌玖'
  const decimal = centsToDecimal(cents)
  const integer = decimal.slice(0, -3)
  let amount = ''
  let zero = false
  for (const [i, digit] of integer.split('').entries()) {
    const place = integer.length - 1 - i
    if (digit === '0') {
      zero = true
    } else {
      amount += (zero ? '零' : '') + digits[Number(digit)]! + ' 拾佰仟'.charAt(place % 4).trim()
      zero = false
    }
    if (place === 4) {
      amount += '万'
    }
  }
  const jiao = Number(decimal.at(-2))
  const fen = Number(decimal.at(-1))
  return (
    '人民币' +
    (amount || '零') +
    '元' +
    (jiao ? digits[jiao] + '角' : fen && amount ? '零' : '') +
    (fen ? digits[fen] + '分' : '整')
  )
}

const traditional = { theme: 'traditional', language: 'zh', paper: 'a4' } as const
const modern = { theme: 'modern', language: 'zh', paper: 'a4' } as const
const trade = { theme: 'trade', language: 'bilingual', paper: 'a4' } as const
const styles = [traditional, modern, trade]
type Preset = {
  theme: 'traditional' | 'modern' | 'trade'
  language: 'zh' | 'bilingual'
  paper: 'a4' | 'us-letter'
}

function quotation(
  presets: Preset[],
  {
    number = 'QT-261221-08',
    currency = 'CNY',
    taxIncluded = true,
    discount = 0,
  }: {
    number?: string
    currency?: 'CNY' | 'JPY' | 'BHD'
    taxIncluded?: boolean
    discount?: number
  } = {},
) {
  const precision = { CNY: 2, JPY: 0, BHD: 3 }[currency]
  const format = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: precision,
    maximumFractionDigits: precision,
  })
  const money = (value: BigDecimal.BigDecimal) =>
    format.format(BigDecimal.format(value) as Intl.StringNumericLiteral)
  // 三组独立报价，不做汇率换算。按币种的小数位直接构造单价。
  const reduction = BigDecimal.make(BigInt(discount), precision)
  let total = BigDecimal.negate(reduction)
  const rows = products.map(([name, english, model, qty, price]) => {
    const unitPrice = BigDecimal.make(BigInt(price), precision)
    const amount = BigDecimal.multiply(unitPrice, BigDecimal.fromBigInt(BigInt(qty)))
    total = BigDecimal.sum(total, amount)
    return { name, english, model, qty, price: money(unitPrice), amount: money(amount) }
  })
  return {
    templateName: 'quotation',
    data: {
      ...parties,
      number,
      rows,
      currency,
      supplierEnglish: 'Chengjiang Precision Co., Ltd.',
      customerEnglish: 'Mingchuan Equipment Co., Ltd.',
      issued: '2026-12-21',
      valid: '2027-01-05',
      total: money(total),
      upper: currency === 'CNY' ? uppercaseCny(Number(BigDecimal.scale(total, 2).value)) : null,
      discount: discount ? money(reduction) : null,
      taxIncluded,
      presets,
    },
    assets: quotationCodes(number),
  }
}

function issue(count: number, priced = false) {
  let total = BigDecimal.fromBigInt(0n)
  const rows = Array.from({ length: count }, (_, i) => {
    const [name, , model, ordered, price] = products[i % products.length]!
    const qty = i % 6 === 1 ? ordered - 2 : ordered
    const amount = priced
      ? BigDecimal.multiply(
          BigDecimal.fromBigInt(BigInt(price)),
          BigDecimal.fromBigInt(BigInt(qty)),
        )
      : undefined
    if (amount) {
      total = BigDecimal.sum(total, amount)
    }
    return {
      id: `M${String(i + 1).padStart(4, '0')}`,
      name,
      model,
      location: `A-${1 + (i % 4)}`,
      lot: `B${210 + i}`,
      ordered,
      qty,
      unit: i % 4 === 2 ? '套' : '件',
      ...(amount && { price, amount: BigDecimal.toNumberUnsafe(amount) }),
    }
  })
  const byUnit = new Map<string, number>()
  for (const row of rows) {
    byUnit.set(row.unit, (byUnit.get(row.unit) ?? 0) + row.qty)
  }
  const amounts = BigDecimal.toNumberUnsafe(total)
  return {
    templateName: 'issue',
    data: {
      ...parties,
      number: 'CK-261221-03',
      source: 'SO-261218-11',
      warehouse: '成品一仓',
      date: '2026-12-21',
      rows,
      quantities: [...byUnit].map(([unit, qty]) => `${qty} ${unit}`).join('　'),
      note: '请按批次分箱，快速接头与密封圈配套交付。以实发数量办理交接，欠发部分随下一批补齐。',
      ...(priced && { total: amounts, upper: uppercaseCny(amounts) }),
    },
  }
}

function statement(scenario: 'mixed' | 'zero' | 'negative' | 'early', count = 68) {
  let total = BigDecimal.fromBigInt(0n)
  const rows = Array.from({ length: count }, (_, i) => {
    const [name, , model, qty, price] = products[Math.floor(i / 2) % products.length]!
    let delta = BigDecimal.multiply(
      BigDecimal.fromBigInt(BigInt(price)),
      BigDecimal.fromBigInt(BigInt(qty)),
    )
    if (scenario === 'early') {
      // 首笔后每两笔抵消，续页可以与期末同额。最后一笔为零金额调整。
      delta = BigDecimal.fromBigInt(i === 0 ? 4100n : i === count - 1 ? 0n : i % 2 ? 500n : -500n)
    } else if (scenario === 'zero' ? i % 2 === 1 : scenario === 'negative' || i % 4 === 1) {
      delta = BigDecimal.negate(delta)
    }
    total = BigDecimal.sum(total, delta)
    return {
      date: `2026-11-${String(1 + Math.floor((30 * i) / count)).padStart(2, '0')}`,
      code: `XS${String(i + 1).padStart(5, '0')}`,
      name,
      model,
      delta: BigDecimal.toNumberUnsafe(delta),
      kind: BigDecimal.isNegative(delta)
        ? i % 3
          ? '收款'
          : '退货'
        : BigDecimal.isZero(delta)
          ? '调整'
          : '销售',
    }
  })
  const opening = BigDecimal.fromBigInt(scenario === 'mixed' ? 28050n : 0n)
  return {
    templateName: 'statement',
    data: {
      ...parties,
      number: 'DZ-261130-01',
      period: '2026-11',
      rows,
      opening: BigDecimal.toNumberUnsafe(opening),
      total: BigDecimal.toNumberUnsafe(total),
      closing: BigDecimal.toNumberUnsafe(BigDecimal.sum(opening, total)),
    },
  }
}

export const examples = ['assessment', 'report', 'issue', 'statement', 'quotation'] as const
export const regressions = [
  'report-short',
  'issue-one',
  'issue-priced',
  'issue-before',
  'issue-after',
  'statement-zero',
  'statement-negative',
  'statement-early',
  'quotation-modern',
  'quotation-changed',
  'quotation-yen',
  'quotation-bhd',
] as const

export function sample(name: (typeof examples)[number] | (typeof regressions)[number]) {
  switch (name) {
    case 'assessment':
      return learningReport(false)
    case 'report':
      return learningReport(true)
    case 'report-short':
      return learningReport(true, false)
    case 'issue':
      return issue(12)
    case 'issue-one':
      return issue(1)
    case 'issue-priced':
      return issue(32, true)
    case 'issue-before':
      return issue(22)
    case 'issue-after':
      return issue(23)
    case 'statement':
      return statement('mixed')
    case 'statement-zero':
      return statement('zero')
    case 'statement-negative':
      return statement('negative')
    case 'statement-early':
      return statement('early')
    case 'quotation':
      return quotation(styles)
    case 'quotation-modern':
      return quotation([modern])
    case 'quotation-changed':
      return quotation(styles, { number: 'QT-17-ABC-0001234', discount: 1103 })
    case 'quotation-yen':
      return quotation([{ ...trade, paper: 'us-letter' }], {
        number: 'QT-JP-01',
        currency: 'JPY',
        taxIncluded: false,
      })
    case 'quotation-bhd':
      return quotation([modern], { number: 'QT-BH-02', currency: 'BHD', taxIncluded: false })
  }
}
