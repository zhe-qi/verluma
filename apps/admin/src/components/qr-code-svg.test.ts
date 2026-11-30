import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'

import { QrCodeSvg } from './qr-code-svg'

it('绑定双因素认证时在本地渲染带无障碍名称的 SVG', () => {
  const svg = renderToStaticMarkup(
    createElement(QrCodeSvg, {
      value: 'otpauth://totp/Verluma:admin?secret=JBSWY3DPEHPK3PXP&issuer=Verluma',
      title: '绑定验证器',
    }),
  )
  expect(svg).toContain('<svg')
  expect(svg).toContain('width="180"')
  expect(svg).toContain('aria-label="绑定验证器"')
  expect(svg).toContain('<path')
})
