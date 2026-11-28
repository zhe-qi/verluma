import { createHash } from 'node:crypto'

import { type CapChallenge } from '#infra/captcha.layer'

/** 与官方 `@cap.js/server` 完全一致的 FNV-1a + xorshift32 PRNG（测试侧独立求解，生产代码不再手写） */
function capPrng(seed: string, length: number): string {
  let state = 2166136261
  for (let i = 0; i < seed.length; i += 1) {
    state ^= seed.charCodeAt(i)
    state += (state << 1) + (state << 4) + (state << 7) + (state << 8) + (state << 24)
  }
  state >>>= 0
  let result = ''
  while (result.length < length) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    result += state.toString(16).padStart(8, '0')
  }
  return result.slice(0, length)
}

/** 测试侧把 Cap.js 挑战真实求解为 nonce 列表（默认难度已调低，保证快速完成） */
export function solveCapChallenge(challenge: CapChallenge): number[] {
  const solutions: number[] = []
  for (let index = 1; index <= challenge.challenge.c; index += 1) {
    const salt = capPrng(`${challenge.token}${index}`, challenge.challenge.s)
    const target = capPrng(`${challenge.token}${index}d`, challenge.challenge.d)
    let nonce = 0
    while (!createHash('sha256').update(`${salt}${nonce}`).digest('hex').startsWith(target)) {
      nonce += 1
    }
    solutions.push(nonce)
  }
  return solutions
}
