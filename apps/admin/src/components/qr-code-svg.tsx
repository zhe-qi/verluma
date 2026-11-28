import { m } from '@/paraglide/messages.js'
import type { ReactElement } from 'react'

/** 纠错等级 M 的格式信息取值（二进制 00）。 */
const ECC_LEVEL_M = 0

/** ISO/IEC 18004 纠错等级 M 的分块表（每项：块数、总码字数、数据码字数，可拼接第二组）。 */
const RS_BLOCK_TABLE_M: readonly (readonly number[])[] = [
  [1, 26, 16],
  [1, 44, 28],
  [1, 70, 44],
  [2, 50, 32],
  [2, 67, 43],
  [4, 43, 27],
  [4, 49, 31],
  [2, 60, 38, 2, 61, 39],
  [3, 58, 36, 2, 59, 37],
  [4, 69, 43, 1, 70, 44],
  [1, 80, 50, 4, 81, 51],
  [6, 58, 36, 2, 59, 37],
  [8, 59, 37, 1, 60, 38],
  [4, 64, 40, 5, 65, 41],
  [5, 65, 41, 5, 66, 42],
  [7, 73, 45, 3, 74, 46],
  [10, 74, 46, 1, 75, 47],
  [9, 69, 43, 4, 70, 44],
  [3, 70, 44, 11, 71, 45],
  [3, 67, 41, 13, 68, 42],
  [17, 68, 42],
  [17, 74, 46],
  [4, 75, 47, 14, 76, 48],
  [6, 73, 45, 14, 74, 46],
  [8, 75, 47, 13, 76, 48],
  [19, 74, 46, 4, 75, 47],
  [22, 73, 45, 3, 74, 46],
  [3, 73, 45, 23, 74, 46],
  [21, 73, 45, 7, 74, 46],
  [19, 75, 47, 10, 76, 48],
  [2, 74, 46, 29, 75, 47],
  [10, 74, 46, 23, 75, 47],
  [14, 74, 46, 21, 75, 47],
  [14, 74, 46, 23, 75, 47],
  [12, 75, 47, 26, 76, 48],
  [6, 75, 47, 34, 76, 48],
  [29, 74, 46, 14, 75, 47],
  [13, 74, 46, 32, 75, 47],
  [40, 75, 47, 7, 76, 48],
  [18, 75, 47, 31, 76, 48],
]

/** 每个校正图形中心坐标表，按版本号索引（版本 1 为空白）。 */
const ALIGNMENT_POSITIONS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134],
  [6, 34, 60, 86, 112, 138],
  [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154],
  [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170],
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)

{
  let value = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if ((value & 0x100) !== 0) {
      value ^= 0x11d
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0
  }
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPolynomial(degree: number): number[] {
  let polynomial = [1]
  for (let i = 0; i < degree; i += 1) {
    const next = Array.from<number>({ length: polynomial.length + 1 }).fill(0)
    const factor = GF_EXP[i]
    for (let j = 0; j < polynomial.length; j += 1) {
      next[j] ^= polynomial[j]
      next[j + 1] ^= gfMul(polynomial[j], factor)
    }
    polynomial = next
  }
  return polynomial
}

function rsRemainder(data: readonly number[], generator: readonly number[]): number[] {
  const remainder = Array.from<number>({ length: generator.length - 1 }).fill(0)
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() as number)
    remainder.push(0)
    for (let i = 0; i < remainder.length; i += 1) {
      remainder[i] ^= gfMul(generator[i + 1], factor)
    }
  }
  return remainder
}

interface RsBlock {
  readonly totalCount: number
  readonly dataCount: number
}

function getRsBlocks(version: number): RsBlock[] {
  const entry = RS_BLOCK_TABLE_M[version - 1]
  const blocks: RsBlock[] = []
  for (let i = 0; i < entry.length; i += 3) {
    const count = entry[i]
    const totalCount = entry[i + 1]
    const dataCount = entry[i + 2]
    for (let j = 0; j < count; j += 1) {
      blocks.push({ totalCount, dataCount })
    }
  }
  return blocks
}

function getDataCodewordCount(version: number): number {
  return getRsBlocks(version).reduce((sum, block) => sum + block.dataCount, 0)
}

function chooseVersion(byteLength: number): number {
  for (let version = 1; version <= 40; version += 1) {
    const countBits = version <= 9 ? 8 : 16
    const required = 4 + countBits + byteLength * 8
    if (required <= getDataCodewordCount(version) * 8) {
      return version
    }
  }
  throw new Error('二维码数据过长，超出编码容量')
}

function toUtf8Bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text))
}

function buildCodewords(bytes: readonly number[], version: number): number[] {
  const bits: number[] = []
  const appendBits = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) {
      bits.push((value >>> i) & 1)
    }
  }

  const countBits = version <= 9 ? 8 : 16
  appendBits(0b0100, 4)
  appendBits(bytes.length, countBits)
  for (const byte of bytes) {
    appendBits(byte, 8)
  }

  const capacityBits = getDataCodewordCount(version) * 8
  const terminator = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < terminator; i += 1) {
    bits.push(0)
  }
  while (bits.length % 8 !== 0) {
    bits.push(0)
  }
  let padToggle = 0
  while (bits.length < capacityBits) {
    appendBits(padToggle === 0 ? 0xec : 0x11, 8)
    padToggle ^= 1
  }

  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | bits[i + j]
    }
    codewords.push(byte)
  }
  return codewords
}

function interleaveData(version: number, codewords: readonly number[]): number[] {
  const blocks = getRsBlocks(version)
  const dataBlocks: number[][] = []
  const eccBlocks: number[][] = []
  let offset = 0

  for (const block of blocks) {
    const data = codewords.slice(offset, offset + block.dataCount)
    offset += block.dataCount
    dataBlocks.push(data)
    const eccCount = block.totalCount - block.dataCount
    eccBlocks.push(rsRemainder(data, rsGeneratorPolynomial(eccCount)))
  }

  const maxData = Math.max(...blocks.map((block) => block.dataCount))
  const maxEcc = Math.max(...blocks.map((block) => block.totalCount - block.dataCount))
  const result: number[] = []
  for (let i = 0; i < maxData; i += 1) {
    for (let r = 0; r < blocks.length; r += 1) {
      if (i < dataBlocks[r].length) {
        result.push(dataBlocks[r][i])
      }
    }
  }
  for (let i = 0; i < maxEcc; i += 1) {
    for (let r = 0; r < blocks.length; r += 1) {
      if (i < eccBlocks[r].length) {
        result.push(eccBlocks[r][i])
      }
    }
  }
  return result
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array.from<boolean>({ length: size }).fill(false))
}

interface Placement {
  readonly row: number
  readonly col: number
  readonly bit: number
}

function formatPlacements(size: number): Placement[] {
  const placements: Placement[] = []
  for (let i = 0; i <= 5; i += 1) {
    placements.push({ row: i, col: 8, bit: i })
  }
  placements.push({ row: 7, col: 8, bit: 6 })
  placements.push({ row: 8, col: 8, bit: 7 })
  placements.push({ row: 8, col: 7, bit: 8 })
  for (let i = 9; i < 15; i += 1) {
    placements.push({ row: 8, col: 14 - i, bit: i })
  }
  for (let i = 0; i < 8; i += 1) {
    placements.push({ row: 8, col: size - 1 - i, bit: i })
  }
  for (let i = 8; i < 15; i += 1) {
    placements.push({ row: size - 15 + i, col: 8, bit: i })
  }
  return placements
}

function versionPlacements(size: number): Placement[] {
  const placements: Placement[] = []
  for (let i = 0; i < 18; i += 1) {
    const a = size - 11 + (i % 3)
    const b = Math.floor(i / 3)
    placements.push({ row: b, col: a, bit: i })
    placements.push({ row: a, col: b, bit: i })
  }
  return placements
}

function formatBits(mask: number): number {
  const data = (ECC_LEVEL_M << 3) | mask
  let remainder = data
  for (let i = 0; i < 10; i += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537)
  }
  return ((data << 10) | remainder) ^ 0x5412
}

function versionBits(version: number): number {
  let remainder = version
  for (let i = 0; i < 12; i += 1) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25)
  }
  return (version << 12) | remainder
}

function applyFormatBits(matrix: boolean[][], size: number, mask: number): void {
  const bits = formatBits(mask)
  for (const placement of formatPlacements(size)) {
    matrix[placement.row][placement.col] = ((bits >>> placement.bit) & 1) !== 0
  }
  matrix[size - 8][8] = true
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0
    case 1:
      return y % 2 === 0
    case 2:
      return x % 3 === 0
    case 3:
      return (x + y) % 3 === 0
    case 4:
      return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  }
}

function addRunHistory(length: number, history: number[], size: number): void {
  let runLength = length
  if (history[0] === 0) {
    runLength += size
  }
  history.pop()
  history.unshift(runLength)
}

function countFinderPatterns(history: readonly number[]): number {
  const n = history[1]
  const core =
    n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n
  if (!core) {
    return 0
  }
  let count = 0
  if (history[0] >= n * 4 && history[6] >= n) {
    count += 1
  }
  if (history[6] >= n * 4 && history[0] >= n) {
    count += 1
  }
  return count
}

function terminateRun(
  runColor: boolean,
  runLength: number,
  history: number[],
  size: number,
): number {
  let length = runLength
  if (runColor) {
    addRunHistory(length, history, size)
    length = 0
  }
  length += size
  addRunHistory(length, history, size)
  return countFinderPatterns(history)
}

function penaltyScore(matrix: readonly boolean[][], size: number): number {
  const n1 = 3
  const n2 = 3
  const n3 = 40
  const n4 = 10
  let result = 0

  for (let y = 0; y < size; y += 1) {
    let runColor = false
    let runLength = 0
    const history = [0, 0, 0, 0, 0, 0, 0]
    for (let x = 0; x < size; x += 1) {
      if (matrix[y][x] === runColor) {
        runLength += 1
        if (runLength === 5) {
          result += n1
        } else if (runLength > 5) {
          result += 1
        }
      } else {
        addRunHistory(runLength, history, size)
        if (!runColor) {
          result += countFinderPatterns(history) * n3
        }
        runColor = matrix[y][x]
        runLength = 1
      }
    }
    result += terminateRun(runColor, runLength, history, size) * n3
  }

  for (let x = 0; x < size; x += 1) {
    let runColor = false
    let runLength = 0
    const history = [0, 0, 0, 0, 0, 0, 0]
    for (let y = 0; y < size; y += 1) {
      if (matrix[y][x] === runColor) {
        runLength += 1
        if (runLength === 5) {
          result += n1
        } else if (runLength > 5) {
          result += 1
        }
      } else {
        addRunHistory(runLength, history, size)
        if (!runColor) {
          result += countFinderPatterns(history) * n3
        }
        runColor = matrix[y][x]
        runLength = 1
      }
    }
    result += terminateRun(runColor, runLength, history, size) * n3
  }

  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = matrix[y][x]
      if (
        color === matrix[y][x + 1] &&
        color === matrix[y + 1][x] &&
        color === matrix[y + 1][x + 1]
      ) {
        result += n2
      }
    }
  }

  let dark = 0
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (matrix[y][x]) {
        dark += 1
      }
    }
  }
  const total = size * size
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
  result += k * n4
  return result
}

function buildBaseMatrix(version: number): { matrix: boolean[][]; reserved: boolean[][] } {
  const size = version * 4 + 17
  const matrix = createGrid(size)
  const reserved = createGrid(size)

  const set = (row: number, col: number, dark: boolean): void => {
    matrix[row][col] = dark
    reserved[row][col] = true
  }

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }

  const finder = (centerX: number, centerY: number): void => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = centerX + dx
        const y = centerY + dy
        if (x < 0 || y < 0 || x >= size || y >= size) {
          continue
        }
        const distance = Math.max(Math.abs(dx), Math.abs(dy))
        set(y, x, distance !== 2 && distance !== 4)
      }
    }
  }
  finder(3, 3)
  finder(size - 4, 3)
  finder(3, size - 4)

  const positions = ALIGNMENT_POSITIONS[version - 1]
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === positions.length - 1) ||
        (i === positions.length - 1 && j === 0)
      ) {
        continue
      }
      const centerX = positions[i]
      const centerY = positions[j]
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          set(centerY + dy, centerX + dx, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
  }

  for (const placement of formatPlacements(size)) {
    set(placement.row, placement.col, false)
  }
  set(size - 8, 8, true)

  if (version >= 7) {
    for (const placement of versionPlacements(size)) {
      set(placement.row, placement.col, false)
    }
  }

  return { matrix, reserved }
}

function placeData(
  matrix: boolean[][],
  reserved: readonly boolean[][],
  codewords: readonly number[],
): void {
  const size = matrix.length
  const totalBits = codewords.length * 8
  let bitIndex = 0

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5
    }
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!reserved[y][x] && bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3]
          matrix[y][x] = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex += 1
        }
      }
    }
  }
}

/**
 * 将文本编码为 QR 码模块矩阵（ISO/IEC 18004，字节模式 UTF-8，纠错等级 M）。
 * 返回值为 `true` 表示深色模块，矩阵边长 `21 + 4 * (version - 1)`。
 */
export function encodeQrMatrix(text: string): readonly (readonly boolean[])[] {
  const bytes = toUtf8Bytes(text)
  const version = chooseVersion(bytes.length)
  const size = version * 4 + 17
  const codewords = buildCodewords(bytes, version)
  const interleaved = interleaveData(version, codewords)

  const { matrix, reserved } = buildBaseMatrix(version)
  placeData(matrix, reserved, interleaved)

  if (version >= 7) {
    const bits = versionBits(version)
    for (const placement of versionPlacements(size)) {
      matrix[placement.row][placement.col] = ((bits >>> placement.bit) & 1) !== 0
    }
  }

  let bestMask = 0
  let bestScore = Number.POSITIVE_INFINITY
  let bestMatrix = matrix

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = matrix.map((row) => row.slice())
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!reserved[y][x] && maskBit(mask, x, y)) {
          candidate[y][x] = !candidate[y][x]
        }
      }
    }
    applyFormatBits(candidate, size, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestMatrix = candidate
    }
  }

  applyFormatBits(bestMatrix, size, bestMask)
  return bestMatrix
}

export interface QrCodeSvgProps {
  readonly value: string
  readonly size?: number
  readonly className?: string
  readonly title?: string
}

/** 渲染二维码 SVG，保留 4 个模块的静默区以保证可扫描性。 */
export function QrCodeSvg({
  value,
  size = 180,
  className,
  title = m.qr_code_title(),
}: QrCodeSvgProps): ReactElement {
  const matrix = encodeQrMatrix(value)
  const modules = matrix.length
  const quietZone = 4
  const dimension = modules + quietZone * 2

  let path = ''
  for (let y = 0; y < modules; y += 1) {
    for (let x = 0; x < modules; x += 1) {
      if (matrix[y][x]) {
        path += `M${x + quietZone},${y + quietZone}h1v1h-1z`
      }
    }
  }

  return (
    <svg
      viewBox={`0 0 ${dimension} ${dimension}`}
      width={size}
      height={size}
      className={className}
      shapeRendering="crispEdges"
      role="img"
      aria-label={title}
    >
      <title>{title}</title>
      <rect x={0} y={0} width={dimension} height={dimension} fill="white" />
      <path d={path} fill="black" />
    </svg>
  )
}
