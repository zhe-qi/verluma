import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test.use({ storageState: { cookies: [], origins: [] } })

test('移入图片立即扫光，提前移出后继续播完，再次移入可重播', async ({ page }) => {
  await installMockApi(page, 'admin')
  await page.goto('/sign-in')
  const brand = page.locator('.auth-brand')
  const glare = brand.locator('[data-slot="glare"]')
  const resting = await brand.screenshot()
  async function startSweep() {
    await brand.hover()
    return glare.evaluateHandle((band) => {
      const [animation] = band.getAnimations()
      animation.pause()
      animation.currentTime = 0
      return animation
    })
  }
  const first = await startSweep()
  expect(await brand.screenshot()).not.toEqual(resting)
  expect(await first.evaluate((a) => a.effect?.getTiming().duration)).toBe(650)
  await page.mouse.move(0, 0)
  await first.evaluate(async (animation) => {
    animation.play()
    await animation.finished
  })
  await expect(glare).toHaveCSS('opacity', '0')

  const second = await startSweep()
  await second.evaluate((animation) => {
    animation.currentTime = 250
  })
  await page.mouse.move(0, 0)
  await brand.hover()
  expect(
    await glare.evaluate((band, original) => {
      const animations = band.getAnimations()
      return animations.length === 1 && animations[0] === original && original.currentTime === 250
    }, second),
  ).toBe(true)
  await second.evaluate(async (animation) => {
    animation.play()
    await animation.finished
  })
  await brand.hover({ position: { x: 10, y: 10 } })
  expect(await glare.evaluate((band) => band.getAnimations().length)).toBe(0)

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(glare).toBeHidden()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(glare).toBeHidden()
})

test('等待安全校验和登录响应时显示对应状态', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '仅在本地模拟接口下控制响应时序')
  await installMockApi(page, 'admin')
  const captcha = Promise.withResolvers<void>()
  const signIn = Promise.withResolvers<void>()
  await page.route('**/api/auth/captcha/challenge*', async (route) => {
    await captcha.promise
    await route.fallback()
  })
  await page.route('**/api/auth/sign-in/username', async (route) => {
    await signIn.promise
    await route.fallback()
  })
  await page.goto('/sign-in')
  await page.getByRole('button', { name: /^admin\b/ }).click()
  await page.getByRole('button', { name: '登录', exact: true }).click()
  try {
    await expect(page.getByRole('button', { name: '正在安全校验' })).toBeDisabled()
    captcha.resolve()
    await expect(page.getByRole('button', { name: '正在登录' })).toBeDisabled()
  } finally {
    captcha.resolve()
    signIn.resolve()
  }
  await expect(page.getByRole('button', { name: '近 30 天' })).toBeVisible()
})
