import { useEffect, useState } from 'react'

/**
 * 对高频变化的输入值做防抖，用于服务端搜索下拉与筛选，
 * 避免每次按键都立即发起请求。
 */
export function useDebouncedValue<TValue>(value: TValue, delay = 250): TValue {
  const [debouncedValue, setDebouncedValue] = useState(value)

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedValue(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])

  return debouncedValue
}
