const UPPERCASE = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
const LOWERCASE = 'abcdefghijkmnopqrstuvwxyz'
const DIGITS = '23456789'
const SYMBOLS = '!@#$%^&*'
const ALL = UPPERCASE + LOWERCASE + DIGITS + SYMBOLS

function randomInt(maxExclusive: number): number {
  if (maxExclusive <= 0) {
    throw new RangeError('随机范围必须为正整数')
  }
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive
  const buffer = new Uint32Array(1)
  let value = 0
  do {
    crypto.getRandomValues(buffer)
    value = buffer[0]
  } while (value >= limit)
  return value % maxExclusive
}

function pick(source: string): string {
  return source[randomInt(source.length)]
}

/**
 * 使用 Web Crypto 生成强随机密码，保证同时包含大写、小写、数字与安全符号，
 * 并剔除易混淆字符 `0O1lI`。
 */
export function generateStrongPassword(length = 14): string {
  if (!Number.isInteger(length) || length < 4) {
    throw new RangeError('密码长度至少为 4 位')
  }

  const chars = [pick(UPPERCASE), pick(LOWERCASE), pick(DIGITS), pick(SYMBOLS)]
  while (chars.length < length) {
    chars.push(pick(ALL))
  }

  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1)
    const temp = chars[i]
    chars[i] = chars[j]
    chars[j] = temp
  }

  return chars.join('')
}
