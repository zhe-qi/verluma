import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('翻页刷新期间保留已有行，修改和清空关键词都会回到第一页', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控的分页响应验证刷新过程')
  await installMockApi(page)
  const nextPage = Promise.withResolvers<void>()
  const pages: number[] = []
  await page.route('**/api/rpc/admin/dicts/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { page: number; pageSize: number; keyword?: string }
    }
    pages.push(input.page)
    if (input.page === 2) {
      await nextPage.promise
    }
    const code = input.keyword || `dict_page_${input.page}`
    const timestamp = new Date().toISOString()
    await route.fulfill({
      json: {
        json: {
          items: [
            {
              id: '0195b4e2-0000-7000-8000-000000000301',
              code,
              name: code,
              status: 'active',
              description: null,
              isPublic: false,
              sortOrder: 0,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ],
          pagination: { page: input.page, pageSize: input.pageSize, total: 20, totalPages: 2 },
        },
      },
    })
  })

  await page.goto('/system/dicts')
  const secondPage = page.getByRole('button', { name: '第 2 页' })
  const search = page.getByPlaceholder('搜索字典编码或名称...')
  await secondPage.click()
  try {
    await expect(
      page.locator('[aria-busy="true"]').getByRole('row').filter({ hasText: 'dict_page_1' }),
    ).toBeVisible()
  } finally {
    nextPage.resolve()
  }
  await expect(page.getByRole('row').filter({ hasText: 'dict_page_2' })).toBeVisible()
  await search.fill('filtered')
  await expect(page.getByRole('row').filter({ hasText: 'filtered' })).toBeVisible()
  await expect(page.getByRole('button', { name: '第 1 页' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  expect(pages.at(-1)).toBe(1)
  await secondPage.click()
  await expect(secondPage).toHaveAttribute('aria-current', 'page')
  await search.fill('')
  await expect(page.getByRole('row').filter({ hasText: 'dict_page_1' })).toBeVisible()
  await expect(page.getByRole('button', { name: '第 1 页' })).toHaveAttribute(
    'aria-current',
    'page',
  )
})
