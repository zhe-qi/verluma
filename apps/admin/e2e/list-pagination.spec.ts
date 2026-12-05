import { expect, test } from '@playwright/test'

import { installMockApi } from './fixtures/mock-api'

test('窄屏分页将统计与每页条数放在同一行，只在有多页时提供翻页', async ({ page }) => {
  test.skip(Boolean(process.env.E2E_BASE_URL), '使用受控的分页响应验证窄屏布局')
  await page.setViewportSize({ width: 320, height: 720 })
  await installMockApi(page)
  await page.route('**/api/rpc/admin/dicts/list', async (route) => {
    const { json: input } = route.request().postDataJSON() as {
      json: { page: number; pageSize: number }
    }
    const timestamp = new Date().toISOString()
    await route.fulfill({
      json: {
        json: {
          items: [
            {
              id: '0195b4e2-0000-7000-8000-000000000301',
              code: `mobile_page_${input.page}`,
              name: '分页字典',
              status: 'active',
              description: null,
              isPublic: false,
              sortOrder: 0,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ],
          pagination: {
            ...input,
            total: 28,
            totalPages: Math.ceil(28 / input.pageSize),
          },
        },
      },
    })
  })

  await page.goto('/system/dicts')
  const total = page.getByText('共 28 条')
  const pageSize = page.getByRole('combobox', { name: '每页条数' })
  await expect(total).toBeVisible()
  await expect(pageSize).toHaveText('20')
  const totalBox = await total.boundingBox()
  const pageSizeBox = await pageSize.boundingBox()
  expect(totalBox!.y).toBeGreaterThanOrEqual(pageSizeBox!.y)
  expect(totalBox!.y + totalBox!.height).toBeLessThanOrEqual(pageSizeBox!.y + pageSizeBox!.height)

  const pagination = page.getByRole('navigation', { name: '分页' })
  const previous = pagination.getByRole('button', { name: '上一页' })
  const next = pagination.getByRole('button', { name: '下一页' })
  await expect(pagination.getByText('第 1 / 2 页')).toBeVisible()
  await expect(previous).toBeDisabled()
  await next.click()
  await expect(page.getByRole('row').filter({ hasText: 'mobile_page_2' })).toBeVisible()
  await expect(pagination.getByText('第 2 / 2 页')).toBeVisible()
  await expect(next).toBeDisabled()
  await previous.click()
  await expect(page.getByRole('row').filter({ hasText: 'mobile_page_1' })).toBeVisible()

  await pageSize.click()
  await page.getByRole('option', { name: '50' }).click()
  await expect(pageSize).toHaveText('50')
  await expect(pagination).toBeHidden()
  await expect(page.getByRole('button', { name: 'Open TanStack Router Devtools' })).toBeHidden()
})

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
          pagination: {
            page: input.page,
            pageSize: input.pageSize,
            total: input.pageSize * 2,
            totalPages: 2,
          },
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
