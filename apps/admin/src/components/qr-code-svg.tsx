import { m } from '@/paraglide/messages.js'
import { QRCodeSVG } from 'qrcode.react'
import type { ReactElement } from 'react'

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
  return (
    <QRCodeSVG
      value={value}
      size={size}
      level="M"
      boostLevel={false}
      marginSize={4}
      className={className}
      role="img"
      aria-label={title}
      title={title}
    />
  )
}
