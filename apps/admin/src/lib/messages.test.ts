import { expect, it } from 'vitest'

import english from '../../messages/en.json'
import chinese from '../../messages/zh-CN.json'

function parameters(message: string) {
  return [...new Set(message.match(/\{[a-zA-Z_]\w*\}/g) ?? [])].sort()
}

it('每条简体中文消息都有英文译文，插值参数一致', () => {
  const translations: Record<string, string> = english
  expect(Object.keys(translations).sort()).toEqual(Object.keys(chinese).sort())
  for (const [key, original] of Object.entries(chinese)) {
    if (key === '$schema') {
      continue
    }
    const translation = translations[key]!
    expect({ [key]: translation.trim() }).not.toEqual({ [key]: '' })
    expect({ [key]: parameters(translation) }).toEqual({ [key]: parameters(original) })
  }
})
