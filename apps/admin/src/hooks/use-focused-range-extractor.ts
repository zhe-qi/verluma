import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual'
import { useCallback } from 'react'

// 滚动时保留持有键盘焦点的行，避免焦点跳出弹层。
export function useFocusedRangeExtractor(index: number | null) {
  return useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range)
      if (index === null || index < 0 || index >= range.count || indexes.includes(index)) {
        return indexes
      }
      return [...indexes, index].sort((a, b) => a - b)
    },
    [index],
  )
}
