import { cn } from '@/lib/utils'
import { type ImgHTMLAttributes } from 'react'

// logo-mark.png 已按彩色图形实际边界裁掉四周透明留白并居中，避免在方形容器里
// 因原图 512×512 的偏移留白被缩成一团、视觉宽高失衡。
export function Logo({
  className,
  alt = 'Verluma',
  ...props
}: ImgHTMLAttributes<HTMLImageElement>) {
  return (
    <img
      src="/images/logo-mark.png"
      alt={alt}
      draggable={false}
      className={cn('size-7 shrink-0 object-contain select-none', className)}
      {...props}
    />
  )
}
