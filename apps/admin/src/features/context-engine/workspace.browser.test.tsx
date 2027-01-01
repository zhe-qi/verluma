import '@/styles/index.css'

import { useAuthStore } from '@/stores/auth-store'
import { expect, test } from 'vitest'
import { page } from 'vitest/browser'

import { mount } from './assessment-browser.fixture'
import { RunHistory } from './run-history'

const button = (name: string) => page.getByRole('button', { name, exact: true })
const label = (name: string) => page.getByLabelText(name, { exact: true })

test('核验时间用日历和时分选择器，可取消、清空，不借用本机时区', async () => {
  await page.viewport(365, 730)
  const { calls } = mount(['context:read'], () => undefined)
  await button('按任务核验依据').click()
  await page.getByText('资料范围与时间', { exact: true }).click()
  const input = label('业务有效时刻（东八区）')
  await expect.element(input).toHaveAttribute('type', 'text')
  await input.fill('2026-05-01T08:25')
  const open = button('选择业务有效时刻（东八区）')
  await open.click()
  const popup = page.getByRole('dialog')
  await expect.element(popup.getByRole('grid')).toBeVisible()
  await popup.getByText('15', { exact: true }).click()
  await popup.getByRole('combobox', { name: '小时' }).click()
  await page.getByRole('option', { name: '16', exact: true }).click()
  await popup.getByRole('button', { name: '确认' }).click()
  await expect.element(input).toHaveValue('2026-05-15 16:25')
  await open.click()
  await popup.getByText('14', { exact: true }).click()
  await popup.getByRole('button', { name: '取消' }).click()
  await expect.element(input).toHaveValue('2026-05-15 16:25')
  await open.click()
  await popup.getByRole('button', { name: '清空' }).click()
  await expect.element(input).toHaveValue('')
  expect(calls).toEqual([])
})

function response(text?: string) {
  return {
    version: 1,
    runId: crypto.randomUUID(),
    degraded: false,
    entries: text
      ? [
          {
            id: 'entry',
            text,
            basis: { kind: 'document' },
            citations: [
              {
                ref: 'opaque',
                revision: 'r1',
                location: '采购办法',
                precision: 'exact',
                anchor: {
                  kind: 'span',
                  headingPath: [],
                  startLine: 1,
                  endLine: 1,
                  startOffset: 0,
                  endOffset: 10,
                },
              },
            ],
          },
        ]
      : [],
    coverage: [
      {
        needId: 'document',
        result: text
          ? { status: 'supported', entryIds: ['entry'] }
          : { status: 'gap', reason: 'noEvidence' },
      },
    ],
  }
}

test('批量评估只提交问题，区分阴性、降级、误召回与命中。历史不包含原文，可清空', async () => {
  await page.viewport(360, 740)
  const { calls, checkPrivacy, visit } = mount(['context:read'], ({ input }) => {
    if (input.query === '降级') {
      return { ...response(), degraded: true }
    }
    return response(input.query === '阴性' ? undefined : '采购依据的机密正文')
  })
  expect(button('策略对比').query()).toBeNull()
  visit('evaluation')
  const data = label('测试集')
  await data.fill('问题缺少预期')
  await button('开始评估').click()
  await expect.element(page.getByRole('alert')).toBeVisible()
  expect(calls).toHaveLength(0)
  await data.fill('内部问题 | 采购依据\n阴性 | -\n降级 | -\n无关 | -\n漏召回 | 规定')
  await button('开始评估').click()
  await expect.element(page.getByText('已完成 5 / 5')).toBeVisible()
  const negative = page.getByText('符合预期，无结果')
  await expect.element(negative).toBeVisible()
  expect(negative.element().scrollHeight).toBeLessThanOrEqual(negative.element().clientHeight + 1)
  await expect.element(page.getByText('意外交付')).toBeVisible()
  await expect.element(page.getByText('无法判定')).toBeVisible()
  await expect.element(page.getByText('未命中', { exact: true })).toBeVisible()
  await expect.element(page.getByText('#1', { exact: true })).toBeVisible()
  expect(calls[0]).toEqual({
    action: 'resolve',
    input: { version: 1, task: 'lookup', query: '内部问题' },
  })
  expect(calls).toHaveLength(5)
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
  await button('运行记录').click()
  await expect.element(button('清空')).toBeEnabled()
  const drawer = page.getByRole('dialog', { name: '运行记录' })
  expect(drawer.element().textContent).not.toContain('机密正文')
  expect(drawer.element().textContent).not.toContain('内部问题')
  await button('清空').click()
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click()
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument()
  await button('清空').click()
  await page.getByRole('alertdialog').getByRole('button', { name: '清空' }).click()
  await expect.element(page.getByText('暂时没有运行记录')).toBeVisible()
  await drawer.getByRole('button', { name: '关闭', exact: true }).click()
  await expect
    .element(data)
    .toHaveValue('内部问题 | 采购依据\n阴性 | -\n降级 | -\n无关 | -\n漏召回 | 规定')
  await expect.element(page.getByText('已完成 5 / 5')).toBeVisible()
  checkPrivacy()
})

test('停止评估会中止在途请求，不发送后续问题，撤权清除测试集', async () => {
  let aborted = false
  const { calls, revoke, visit } = mount(
    ['context:read'],
    (_, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          aborted = true
          resolve(response('迟到'))
        })
      }),
  )
  visit('evaluation')
  await label('测试集').fill('第一项 | 迟到\n第二项 | -')
  await button('开始评估').click()
  await expect.poll(() => calls.length).toBe(1)
  await button('停止评估').click()
  await expect.poll(() => aborted).toBe(true)
  expect(calls).toHaveLength(1)
  await expect.element(button('导出报告')).toBeDisabled()
  revoke()
  await expect.element(label('测试集')).not.toBeInTheDocument()
})

test('建档弹窗中的日期可用日历调整，提交仍保留东八区分钟值', async () => {
  await page.viewport(1180, 820)
  const { calls } = mount(['context:write'], ({ action }) =>
    action === 'catalog'
      ? { rows: [], formats: ['txt'] }
      : action === 'createDocument'
        ? { documentId: crypto.randomUUID(), collectionId: crypto.randomUUID() }
        : {
            created: true,
            revisionId: crypto.randomUUID(),
            publishSeq: '1',
            buildId: crypto.randomUUID(),
          },
  )
  await button('录入正文').click()
  const modal = page.getByRole('dialog', { name: '录入正文' })
  await modal.getByRole('switch', { name: '新建全员集合' }).click()
  await modal.getByLabelText('新集合名称').fill('差旅')
  await modal.getByRole('checkbox', { name: '我已确认资料的可见范围' }).click()
  await modal.getByLabelText('文档标题').fill('差旅费用管理办法')
  await modal
    .getByLabelText('正文', { exact: true })
    .fill('员工应在出差结束后十个工作日内提交报销申请。')
  await modal.getByLabelText('生效时间（东八区）', { exact: true }).fill('2026-05-01 09:10')
  await button('选择生效时间（东八区）').click()
  const calendar = page.getByRole('dialog', { name: '生效时间（东八区）', exact: true })
  await calendar.getByText('18', { exact: true }).click()
  await calendar.getByRole('button', { name: '确认' }).click()
  await modal.getByRole('button', { name: '录入正文' }).click()
  await expect
    .poll(() => calls.find((c) => c.action === 'submit')?.input.validFrom)
    .toBe('2026-05-18T09:10:00+08:00')
})

test('切换账号后清空跨页摘要，切回原账号也不恢复', async () => {
  const { visit } = mount(['context:read'], () => response('依据'))
  visit('evaluation')
  await label('测试集').fill('问题 | 依据')
  await button('开始评估').click()
  await expect.element(page.getByText('已完成 1 / 1')).toBeVisible()
  await button('运行记录').click()
  await expect.element(button('清空')).toBeEnabled()
  const { auth } = useAuthStore.getState()
  useAuthStore.setState({ auth: { ...auth, user: { ...auth.user!, id: crypto.randomUUID() } } })
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  await button('运行记录').click()
  await expect.element(page.getByText('暂时没有运行记录')).toBeVisible()
  useAuthStore.setState({ auth })
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument()
  await button('运行记录').click()
  await expect.element(button('清空')).toBeDisabled()
})

test('运行记录复用日志表格，筛选只在本地执行，空结果保留表头', async () => {
  const summary = response('依据')
  const { calls, visit, checkPrivacy } = mount(['context:read'], () => summary)
  visit('evaluation')
  await label('测试集').fill('问题 | 依据')
  await button('开始评估').click()
  await expect.element(page.getByText('已完成 1 / 1')).toBeVisible()
  await button('运行记录').click()
  await expect.element(page.getByText(summary.runId)).toBeVisible()
  expect(document.querySelector('[data-slot="list-table-content"]')).toBeTruthy()
  const header = page.getByRole('columnheader', { name: '完成时间' })
  await expect.element(header).toBeVisible()
  const search = label('搜索运行标识')
  await search.fill('missing-run')
  await expect.element(button('清除搜索和筛选')).toBeVisible()
  await expect.element(header).toBeVisible()
  expect(page.getByText(summary.runId).query()).toBeNull()
  await button('清除搜索和筛选').click()
  await expect.element(page.getByText(summary.runId)).toBeVisible()
  await label('全部运行类型').click()
  await page.getByRole('option', { name: '检索测试' }).click()
  await expect.element(button('清除搜索和筛选')).toBeVisible()
  expect(calls).toHaveLength(1)
  checkPrivacy()
})

test('运行记录按页展示，搜索回到首页，列设置不影响时间主列', async () => {
  await page.viewport(1280, 760)
  const runs = Array.from({ length: 30 }, (_, i) => ({
    kind: 'search' as const,
    at: '2026-10-09T01:02:03Z',
    runId: 'run-' + i,
    elapsedMs: i,
    count: i,
  }))
  const { calls, checkPrivacy } = mount(
    ['context:read'],
    () => undefined,
    <RunHistory runs={runs} clear={() => undefined} />,
  )
  const first = page.getByText('run-0', { exact: true })
  await expect.element(first).toBeVisible()
  await button('下一页').click()
  await expect.element(page.getByText('run-29')).toBeVisible()
  expect(first.query()).toBeNull()
  await label('搜索运行标识').fill('run-0')
  await expect.element(first).toBeVisible()
  await button('显示设置').click()
  expect(page.getByRole('checkbox', { name: '完成时间' }).query()).toBeNull()
  await page.getByRole('checkbox', { name: '用时' }).click()
  await expect.element(page.getByRole('columnheader', { name: '用时' })).not.toBeInTheDocument()
  expect(calls).toHaveLength(0)
  checkPrivacy()
})

test('检索测试可打开策略对比，关闭运行记录保留输入', async () => {
  const { calls, checkPrivacy } = mount(['context:read', 'context:write'], () => undefined)
  await button('策略对比').click()
  const query = label('检索问题')
  await query.fill('仅保留在当前页面的对比问题')
  await button('运行记录').click()
  await expect.element(page.getByRole('dialog', { name: '运行记录' })).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await expect.element(query).toHaveValue('仅保留在当前页面的对比问题')
  expect(calls).toHaveLength(0)
  checkPrivacy()
})
