import { expect, it } from 'vitest'

import { instantToDate } from '@verluma/db/columns'

import { parseSessionExpiry } from './session-expiry.ts'

it('会话过期时间接受 Date 和带偏移的时间点，拒绝无效值与缺少时区的文本', () => {
  const utc = '2026-11-25T06:30:00.123Z'
  const date = instantToDate(Temporal.Instant.from(utc))
  expect(parseSessionExpiry(date)?.toString()).toBe(utc)
  expect(parseSessionExpiry('2026-11-25T14:30:00.123456+08:00')?.toString()).toBe(
    '2026-11-25T06:30:00.123456Z',
  )
  date.setTime(NaN)
  for (const invalid of [date, '2026-11-25T06:30:00', '', null]) {
    expect(parseSessionExpiry(invalid)).toBeNull()
  }
})
