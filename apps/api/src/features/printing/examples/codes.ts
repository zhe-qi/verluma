// 样例仅对短单号编码。固定规格便于校验留白与印刷尺寸，不接受 URL、路径或自由文本。
export function quotationCodes(number: string) {
  if (!/^[A-Z0-9-]{1,17}$/.test(number)) {
    throw new RangeError('单号应为 1 至 17 位大写字母、数字或连字符')
  }
  return { 'qr.svg': qrCode(number), 'barcode.svg': code39(number) }
}

function svg(width: number, height: number, path: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="white"/><path d="${path}"/></svg>`
}

function code39(number: string) {
  // 九段自左向右交替为条、空。1 表示宽段，首尾星号为起止符。
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-*'
  const patterns = [
    0x034, 0x121, 0x061, 0x160, 0x031, 0x130, 0x070, 0x025, 0x124, 0x064, 0x109, 0x049, 0x148,
    0x019, 0x118, 0x058, 0x00d, 0x10c, 0x04c, 0x01c, 0x103, 0x043, 0x142, 0x013, 0x112, 0x052,
    0x007, 0x106, 0x046, 0x016, 0x181, 0x0c1, 0x1c0, 0x091, 0x190, 0x0d0, 0x085, 0x094,
  ]
  let x = 10
  let path = ''
  for (const char of `*${number}*`) {
    const pattern = patterns[alphabet.indexOf(char)]!
    for (let i = 8; i >= 0; i--) {
      const width = pattern & (1 << i) ? 2.5 : 1
      if (i % 2 === 0) {
        path += `M${x} 0h${width}v32H${x}Z`
      }
      x += width
    }
    x++
  }
  return svg(x + 9, 32, path)
}

// QR 版本 1-L，字节模式，一个数据块（19 个数据码字、7 个纠错码字）。
function qrCode(number: string) {
  const bytes = Buffer.alloc(26)
  const bits =
    '0100' +
    number.length.toString(2).padStart(8, '0') +
    number
      .split('')
      .map((char) => char.charCodeAt(0).toString(2).padStart(8, '0'))
      .join('') +
    '0000'
  for (let i = 0; i < 19; i++) {
    bytes[i] =
      i * 8 < bits.length
        ? Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2)
        : (i - number.length) % 2 === 0
          ? 0xec
          : 0x11
  }
  const remainder = Buffer.from(bytes)
  for (let i = 0; i < 19; i++) {
    const factor = remainder[i]!
    for (const [j, coefficient] of [127, 122, 154, 164, 11, 68, 117].entries()) {
      let product = 0
      for (let bit = 7; bit >= 0; bit--) {
        product = (product << 1) ^ (product & 128 ? 0x11d : 0)
        if (coefficient & (1 << bit)) {
          product ^= factor
        }
      }
      remainder[i + j + 1] = remainder[i + j + 1]! ^ product
    }
  }
  remainder.copy(bytes, 19, 19)
  const modules = new Map<number, boolean>()
  const set = (x: number, y: number, dark: boolean) => modules.set(y * 21 + x, dark)
  for (const [cx, cy] of [
    [3, 3],
    [17, 3],
    [3, 17],
  ] as const) {
    for (let x = Math.max(0, cx - 4); x <= Math.min(20, cx + 4); x++) {
      for (let y = Math.max(0, cy - 4); y <= Math.min(20, cy + 4); y++) {
        const radius = Math.max(Math.abs(x - cx), Math.abs(y - cy))
        set(x, y, radius !== 4 && radius !== 2)
      }
    }
  }
  for (let i = 8; i <= 12; i++) {
    set(i, 6, i % 2 === 0)
    set(6, i, i % 2 === 0)
  }
  // 两处格式信息均指定 L 级、掩码 0。
  for (let i = 0; i < 15; i++) {
    const dark = (0x77c4 & (1 << i)) !== 0
    set(i <= 7 ? 8 : i === 8 ? 7 : 14 - i, i >= 7 ? 8 : i === 6 ? 7 : i, dark)
    set(i < 8 ? 20 - i : 8, i < 8 ? 8 : i + 6, dark)
  }
  set(8, 13, true)
  let bit = 0
  for (const [index, right] of [20, 18, 16, 14, 12, 10, 8, 5, 3, 1].entries()) {
    for (let i = 0; i < 21; i++) {
      const y = index % 2 === 0 ? 20 - i : i
      for (const x of [right, right - 1]) {
        if (!modules.has(y * 21 + x)) {
          const dark = (bytes[bit >> 3]! & (128 >> (bit % 8))) !== 0
          set(x, y, dark !== ((x + y) % 2 === 0))
          bit++
        }
      }
    }
  }
  let path = ''
  for (const [index, dark] of modules) {
    if (dark) {
      path += `M${4 + (index % 21)} ${4 + Math.floor(index / 21)}h1v1h-1Z`
    }
  }
  return svg(29, 29, path)
}
