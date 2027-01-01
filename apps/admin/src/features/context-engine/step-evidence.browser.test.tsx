import '@/styles/index.css'

import { expect, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { mount } from './assessment-browser.fixture'
import { StepEvidence } from './step-evidence'

const refs = ['primary', 'exception']
function item(ref: unknown) {
  return {
    ref,
    source: 'record',
    revision: 'r1',
    title: '引用 ' + String(ref),
    text: ref === refs[0] ? '凭票即可申报。' : '暂停期间禁止申报。',
    locations: [{ kind: 'record', label: '原始记录' }],
    precision: 'exact',
    reviewRequired: false,
  }
}

test('确认前同时展示主文和例外，不把受控原文放入客户端查询缓存', async () => {
  await page.viewport(360, 740)
  const confirm = vi.fn<() => void>()
  const { calls, checkPrivacy } = mount(
    ['context:read'],
    ({ input }) => item(input.ref),
    <StepEvidence refId="primary" refs={refs} readLabel="我已核对全部原文" onRead={confirm} />,
  )
  await expect.element(page.getByText('凭票即可申报。')).toBeVisible()
  await expect.element(page.getByText('暂停期间禁止申报。')).toBeVisible()
  expect(calls.map((c) => c.input.ref)).toEqual(refs)
  await page.getByRole('button', { name: '我已核对全部原文' }).click()
  expect(confirm).toHaveBeenCalledOnce()
  checkPrivacy()
})

test('同轮其他必要原文撤回时撤下整组，不给遗漏例外的确认入口', async () => {
  const { calls, checkPrivacy } = mount(
    ['context:read'],
    ({ input }) =>
      input.ref === 'primary' ? item(input.ref) : new Response(null, { status: 403 }),
    <StepEvidence refId="primary" refs={refs} readLabel="我已核对全部原文" onRead={() => {}} />,
  )
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(page.getByRole('button').elements()).toHaveLength(0)
  expect(page.getByText('凭票即可申报。').elements()).toHaveLength(0)
  checkPrivacy()
})
