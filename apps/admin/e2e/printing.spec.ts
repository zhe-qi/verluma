import { expect, test, type Page } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

const endpoint = '**/api/admin/printing/dict-items/pdf'
const dictTypeId = '0195b4e2-0000-7000-8000-000000000301'

async function openItems(page: Page) {
  await installMockApi(page)
  await page.goto('/system/dicts')
  await page.getByRole('button', { name: '字典项', exact: true }).click()
  await expect(page.getByText('全部 1 项，含停用项')).toBeVisible()
  return page.getByRole('button', { name: '预览 PDF' })
}

test.beforeEach(() => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控响应验证同一 PDF 的预览、下载和释放')
})

test('预览、下载与新窗口复用同一份 PDF，重新生成和关闭都释放旧地址', async ({ page }) => {
  const pdf = await page.pdf()
  let calls = 0
  await page.route(endpoint, async (route) => {
    calls++
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ dictTypeId })
    await route.fulfill({ contentType: 'application/pdf', body: pdf })
  })
  const open = await openItems(page)
  await open.click()
  const dialog = page.getByRole('dialog', { name: '字典项清单' })
  const frame = dialog.locator('iframe')
  await expect(frame).toHaveAttribute('src', /^blob:/)
  const url = await frame.getAttribute('src')
  await expect(dialog.getByRole('link', { name: '新窗口打开' })).toHaveAttribute('href', url!)
  const link = dialog.getByRole('link', { name: '下载' })
  await expect(link).toHaveAttribute('href', url!)
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()])
  expect(download.suggestedFilename()).toBe('dict-items.pdf')
  expect(
    await (await download.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks)),
  ).toEqual(pdf)
  await expect(dialog.getByRole('button', { name: '打印' })).toBeEnabled()
  expect(calls).toBe(1)
  await dialog.getByRole('button', { name: '重新生成' }).click()
  await expect(frame).not.toHaveAttribute('src', url!)
  await expect(frame).toHaveAttribute('src', /^blob:/)
  const second = await frame.getAttribute('src')
  await dialog.getByRole('button', { name: '关闭' }).click()
  await expect(dialog).toBeHidden()
  expect(
    await page.evaluate(
      async (urls) =>
        Promise.all(
          urls.map((href) =>
            fetch(href!).then(
              () => true,
              () => false,
            ),
          ),
        ),
      [url, second],
    ),
  ).toEqual([false, false])
  await open.click()
  await expect(frame).toHaveAttribute('src', /^blob:/)
  expect(calls).toBe(3)
})

test('关闭取消生成，重开显示服务器限额，重试不会收到过期响应', async ({ page }) => {
  const pending = Promise.withResolvers<void>()
  let calls = 0
  await page.route(endpoint, async (route) => {
    if (++calls === 1) {
      await pending.promise
      await route.abort()
      return
    }
    await route.fulfill({
      status: 422,
      json: {
        code: 'UNPROCESSABLE_ENTITY',
        message: '此字典超过 500 项，无法生成完整清单',
        traceId: 'pdf-limit',
      },
    })
  })
  const open = await openItems(page)
  const dialog = page.getByRole('dialog', { name: '字典项清单' })
  await open.click()
  await expect(dialog.getByRole('status')).toBeVisible()
  await expect.poll(() => calls).toBe(1)
  const cancelled = page.waitForEvent('requestfailed', (req) =>
    req.url().endsWith('/printing/dict-items/pdf'),
  )
  await dialog.getByRole('button', { name: '关闭' }).click()
  await cancelled
  pending.resolve()
  await open.click()
  await expect(dialog.getByRole('alert')).toContainText('超过 500 项')
  await expect(dialog.getByRole('link', { name: '下载' })).toHaveCount(0)
  await dialog.getByRole('button', { name: '重试' }).click()
  await expect.poll(() => calls).toBe(3)
})
