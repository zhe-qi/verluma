import { useState } from 'react'

export interface DetailDrawerController<T> {
  readonly selected: T | null
  readonly open: boolean
  readonly show: (item: T) => void
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete: (open: boolean) => void
}

/**
 * 详情抽屉选中态：关闭动画结束后才清空选中项，避免退场时标题、描述与内容闪空。
 */
export function useDetailDrawer<T>(initial: T | null = null): DetailDrawerController<T> {
  const [selected, setSelected] = useState<T | null>(initial)
  const [open, setOpen] = useState(initial !== null)

  return {
    selected,
    open,
    show: (item) => {
      setSelected(item)
      setOpen(true)
    },
    onOpenChange: setOpen,
    onOpenChangeComplete: (next) => {
      if (!next) {
        setSelected(null)
      }
    },
  }
}
