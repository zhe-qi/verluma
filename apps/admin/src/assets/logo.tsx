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

export function SidebarLogo() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 352 352"
      fill="currentColor"
      className="size-8! shrink-0 group-data-[collapsible=icon]:size-[26px]!"
    >
      <path d="M60 170L15 108L19 83L161 16L173 38L43 245L133 189L179 250L182 289L127 215L32 272L17 249L142 47L32 100L71 152Z" />
      <path d="M103 235L120 225L183 317L314 58L231 106L216 90L321 31L337 56L195 337H171Z" />
      <path d="M178 73L202 73L264 146L254 165Z" />
      <path d="M285 172L332 228L328 249L219 301L234 273L314 235L276 190Z" />
      <path d="M79 199L90 180L106 204L89 214Z" />
      <path d="M179 74L194 157L248 173L194 190L180 259L164 190L111 173L164 157Z" />
    </svg>
  )
}
