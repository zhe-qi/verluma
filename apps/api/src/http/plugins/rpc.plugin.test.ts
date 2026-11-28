import { describe, expect, it } from 'vitest'

import { isCookieCsrfAllowed, type CsrfCheckRequest } from './rpc.plugin.ts'

const TRUSTED_ORIGIN = 'http://localhost:5173'
const trust = new Set([TRUSTED_ORIGIN])

function request(headers: CsrfCheckRequest['headers'], method = 'POST'): CsrfCheckRequest {
  return { method, headers }
}

describe('rpc.plugin Cookie 作用域 CSRF fail-closed', () => {
  it('带 Cookie 的非安全方法缺失 Origin/Referer/Sec-Fetch-Site 时拒绝', () => {
    expect(isCookieCsrfAllowed(request({ cookie: 'better-auth.session_token=abc' }), trust)).toBe(
      false,
    )
  })

  it('带 Cookie + 可信 Origin 放行', () => {
    expect(
      isCookieCsrfAllowed(
        request({ cookie: 'better-auth.session_token=abc', origin: TRUSTED_ORIGIN }),
        trust,
      ),
    ).toBe(true)
  })

  it('带 Cookie + 仅可信 Referer 放行', () => {
    expect(
      isCookieCsrfAllowed(
        request({
          cookie: 'better-auth.session_token=abc',
          referer: `${TRUSTED_ORIGIN}/settings`,
        }),
        trust,
      ),
    ).toBe(true)
  })

  it('带 Cookie + Sec-Fetch-Site: same-origin 放行', () => {
    expect(
      isCookieCsrfAllowed(
        request({
          cookie: 'better-auth.session_token=abc',
          'sec-fetch-site': 'same-origin',
        }),
        trust,
      ),
    ).toBe(true)
  })

  it('带 Cookie + 不可信 Origin 或 cross-site 一律拒绝', () => {
    expect(
      isCookieCsrfAllowed(
        request({ cookie: 'better-auth.session_token=abc', origin: 'https://evil.example.com' }),
        trust,
      ),
    ).toBe(false)
    expect(
      isCookieCsrfAllowed(
        request({
          cookie: 'better-auth.session_token=abc',
          'sec-fetch-site': 'cross-site',
        }),
        trust,
      ),
    ).toBe(false)
    expect(
      isCookieCsrfAllowed(
        request({
          cookie: 'better-auth.session_token=abc',
          origin: TRUSTED_ORIGIN,
          'sec-fetch-site': 'cross-site',
        }),
        trust,
      ),
    ).toBe(false)
  })

  it('带 Cookie + same-site 但无可信 Origin/Referer 时拒绝', () => {
    expect(
      isCookieCsrfAllowed(
        request({
          cookie: 'better-auth.session_token=abc',
          'sec-fetch-site': 'same-site',
        }),
        trust,
      ),
    ).toBe(false)
  })

  it('纯 Authorization: Bearer（无 Cookie）缺失三头仍放行', () => {
    expect(isCookieCsrfAllowed(request({ authorization: 'Bearer token' }), trust)).toBe(true)
  })

  it('无 Cookie 缺失三头放行', () => {
    expect(isCookieCsrfAllowed(request({}), trust)).toBe(true)
  })

  it('安全方法携带 Cookie 时不拦截', () => {
    expect(
      isCookieCsrfAllowed(request({ cookie: 'better-auth.session_token=abc' }, 'GET'), trust),
    ).toBe(true)
  })
})
