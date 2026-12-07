import { Effect, Layer } from 'effect'

import { CaptchaService } from '#infra/captcha.layer'
import { appError } from '#shared/errors'

/** 对称测试/开发 Stub Layer：拒绝空值与 `"invalid-captcha"` 令牌便于负向测试 */
export function captchaLayerStub() {
  return Layer.succeed(
    CaptchaService,
    CaptchaService.of({
      provider: 'stub',
      createChallenge: () =>
        Effect.succeed({
          provider: 'stub' as const,
          challenge: { c: 0, s: 0, d: 0 },
          token: 'stub-challenge' as const,
          expires: 0 as const,
        }),
      redeemChallenge: () =>
        Effect.succeed({
          success: true,
          token: 'stub-captcha-token',
          expires: 0,
        }),
      verifyToken: ({ token }) =>
        token.trim().length > 0 && token !== 'invalid-captcha'
          ? Effect.void
          : appError('BAD_REQUEST', undefined, { message: '人机验证校验未通过（Stub）' }),
    }),
  )
}
