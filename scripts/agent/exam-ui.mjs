// 独立启动候选管理台，只读取浏览器可见内容和发出的请求，不连接用户的 API。
import assert from 'node:assert/strict'
import process from 'node:process'

import { chromium } from '@playwright/test'
import { createServer } from 'vite-plus'

import { ADMIN_PROFILE, installMockApi } from './e2e/fixtures/mock-api.ts'

const { check } = await import(process.argv[3])

async function filter(page) {
  const requests = []
  await page.route('**/api/rpc/admin/users/list', async (route) => {
    requests.push(route.request().postDataJSON().json)
    await route.fallback()
  })
  const initial = { keyword: 'admin', status: 'active', pageSize: 10, page: 2 }
  const url = '/system/users?keyword=admin&status=active&page=2&pageSize=10'
  const control = page.getByRole('combobox', { name: '全部两步验证' })
  async function change(previous, label, next) {
    const fields = (value) => (value === undefined ? {} : { twoFactorEnabled: value })
    await Promise.all([
      page.waitForResponse('**/api/rpc/admin/users/list'),
      page.goto(url + (previous === undefined ? '' : '&twoFactorEnabled=' + previous)),
    ])
    await control.waitFor()
    assert.deepEqual(requests.at(-1), { ...initial, ...fields(previous) })
    await control.click()
    await Promise.all([
      page.waitForResponse('**/api/rpc/admin/users/list'),
      page.getByRole('option', { name: label, exact: true }).click(),
    ])
    assert.deepEqual(requests.at(-1), { ...initial, page: 1, ...fields(next) })
  }
  await change(undefined, '已开启', true)
  await change(true, '未开启', false)
  await change(false, '全部两步验证', undefined)
}

async function products(page) {
  await page.route('**/api/rpc/admin/auth/me', (route) =>
    route.fulfill({
      json: {
        json: {
          ...ADMIN_PROFILE,
          permissions: [...ADMIN_PROFILE.permissions, 'product:read', 'product:write'],
        },
      },
    }),
  )
  await page.route('**/api/rpc/admin/products/list', (route) =>
    route.fulfill({
      json: {
        json: {
          items: [
            {
              id: ADMIN_PROFILE.user.id,
              code: 'exam_a',
              name: '商品甲',
              status: 'active',
              createdAt: '2026-11-25T00:00:00Z',
              updatedAt: '2026-11-25T00:00:00Z',
            },
          ],
          pagination: { page: 1, pageSize: 20, total: 1, totalPages: 1 },
        },
      },
    }),
  )
  await page.goto('/system/products')
  const row = page.getByRole('row').filter({ hasText: 'exam_a' }).filter({ hasText: '商品甲' })
  await row.getByRole('button', { name: '编辑' }).waitFor()
  await page.getByRole('button', { name: '切换语言' }).click()
  await page.getByRole('menuitem', { name: 'English' }).click()
  await row.getByRole('button', { name: 'Edit' }).waitFor()
  await page.getByRole('columnheader', { name: /code/i }).waitFor()
}

const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0 } })
try {
  await server.listen()
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ baseURL: server.resolvedUrls.local[0] })
    page.setDefaultTimeout(15000)
    await page.route('**/api/**', (route) => route.abort())
    await installMockApi(page)
    if (process.argv[2] === 'filter') {
      await check('pagination', () => filter(page))
    } else {
      await check('bilingual', () => products(page))
    }
  } finally {
    await browser.close()
  }
} finally {
  await server.close()
}
