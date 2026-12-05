/**
 * 主题色（强调色）工具：统一归一化用户输入的十六进制颜色，并按相对亮度推导可读的前景色。
 * 颜色仅在运行时由用户通过取色器选择，不在此处硬编码任何预设色值。
 */
const HEX_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

export function normalizeHexColor(value: string | undefined | null): string | null {
  if (!value || !HEX_PATTERN.test(value)) {
    return null
  }
  if (value.length === 4) {
    const [, r, g, b] = value
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase()
  }
  return value.toLowerCase()
}

type Rgb = { readonly r: number; readonly g: number; readonly b: number }

function hexToRgb(hex: string): Rgb {
  const normalized = normalizeHexColor(hex) ?? '#000000'
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16),
  }
}

function rgbToHex({ r, g, b }: Rgb): string {
  const toHex = (channel: number) =>
    Math.max(0, Math.min(255, Math.round(channel)))
      .toString(16)
      .padStart(2, '0')
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

function mixHex(from: string, to: string, weight: number): string {
  const a = hexToRgb(from)
  const b = hexToRgb(to)
  const w = Math.max(0, Math.min(1, weight))
  return rgbToHex({
    r: a.r + (b.r - a.r) * w,
    g: a.g + (b.g - a.g) * w,
    b: a.b + (b.b - a.b) * w,
  })
}

/**
 * 图表色阶：以主题色为基色，按档位向当前明暗模式的背景混合，
 * 让副色（chart-2~5）与主色同色系并逐级淡化，而不是残留默认灰阶。
 */
const CHART_MIX_STEPS = [0, 0.18, 0.36, 0.54, 0.7] as const

export function buildChartPalette(hex: string, mode: 'light' | 'dark'): readonly string[] {
  const surface = mode === 'dark' ? '#101015' : '#ffffff'
  return CHART_MIX_STEPS.map((step) => mixHex(hex, surface, step))
}

function channelToLinear(channel: number): number {
  const value = channel / 255
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b)
}

/** 在纯黑与纯白之间选择对比度更高的文字色（阈值取黑白对比度相等时的相对亮度）。 */
export function getContrastForeground(hex: string): string {
  const normalized = normalizeHexColor(hex) ?? '#000000'
  return relativeLuminance(normalized) > 0.179 ? '#141414' : '#ffffff'
}

/**
 * 为深色侧边栏 / 深色顶栏推导可读的高亮主题色：
 * 浅色模式下用户可能选择较深的品牌色，在深色表面直接叠用会过暗；
 * 亮度低于阈值时按需向纯白温和提亮，保留原色相同时确保文字与选中态清晰。
 */
export function resolveDarkSurfaceAccent(hex: string): string {
  const normalized = normalizeHexColor(hex)
  if (!normalized) {
    return '#f0f2f5'
  }
  const lum = relativeLuminance(normalized)
  if (lum >= 0.22) {
    return normalized
  }
  const boost = lum < 0.06 ? 0.55 : 0.35
  return mixHex(normalized, '#ffffff', boost)
}
