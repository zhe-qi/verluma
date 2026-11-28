import { TZDate } from '@date-fns/tz'
import { format } from 'date-fns'

const DEFAULT_TIMEZONE = 'Asia/Shanghai'

/**
 * 统一时间格式化（`date-fns` v4 + `@date-fns/tz`），默认按东八区（`Asia/Shanghai`）输出等宽可读时间。
 */
export function formatDateTime(iso: string, timeZone: string = DEFAULT_TIMEZONE): string {
  if (!iso) {
    return '—'
  }
  try {
    const zoned = new TZDate(iso, timeZone)
    return format(zoned, 'yyyy-MM-dd HH:mm:ss')
  } catch {
    return iso
  }
}
