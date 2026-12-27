import '@/styles/index.css'

import { ThemeProvider } from '@/context/theme-provider'
import { applySpecPatch, defineCatalog, validateSpec, type Spec } from '@json-render/core'
import { defineRegistry, JSONUIProvider, Renderer } from '@json-render/react'
import { schema } from '@json-render/react/schema'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test } from 'vitest'
import { page } from 'vitest/browser'
import { z } from 'zod'

import { DashboardRangeSchema, type DashboardRange } from '@verluma/contract'

import { TrendCard } from './dashboard-charts'
import { KpiCard } from './dashboard-panels'
import { DashboardRangePicker } from './dashboard-range-picker'

const catalog = defineCatalog(schema, {
  components: {
    Board: { props: z.strictObject({}), slots: ['default'], description: '工作台' },
    Metric: { props: z.strictObject({ key: z.literal('operations') }), description: '管理操作' },
    Trend: { props: z.strictObject({ range: DashboardRangeSchema }), description: '个人操作趋势' },
  },
  actions: {},
})
const { registry } = defineRegistry(catalog, {
  components: {
    Board: ({ children }) => <div>{children}</div>,
    Metric: ({ props }) => (
      <KpiCard
        kpi={{
          key: props.key,
          label: '管理操作',
          value: '76',
          numericValue: 76,
          delta: 0,
          deltaUnit: 'percent',
          hint: '管理操作量',
          spark: [35, 41],
        }}
      />
    ),
    Trend: ({ props }) => {
      const [range, setRange] = useState<DashboardRange>(props.range)
      return (
        <>
          <DashboardRangePicker range={range} onChange={setRange} />
          <TrendCard
            scoped={false}
            trend={{
              totalOperations: 76,
              totalLogins: 2,
              delta: 0,
              granularity: 'day',
              footnote: '按日统计',
              points: [
                { bucketKey: '2026-12-01', label: '12月1日', operations: 35, logins: 1 },
                { bucketKey: '2026-12-02', label: '12月2日', operations: 41, logins: 1 },
              ],
            }}
          />
        </>
      )
    },
  },
})
const preset: Spec = {
  root: 'board',
  elements: {
    board: { type: 'Board', props: {}, children: ['metric', 'trend'] },
    metric: { type: 'Metric', props: { key: 'operations' }, children: [] },
    trend: { type: 'Trend', props: { range: '30d' }, children: [] },
  },
}

test('局部修改周期后重新加载，保留指标、趋势图和周期交互', async () => {
  const draft = applySpecPatch(structuredClone(preset), {
    op: 'replace',
    path: '/elements/trend/props/range',
    value: '7d',
  })
  const restored: Spec = JSON.parse(JSON.stringify(draft))
  expect(catalog.validate(restored).success).toBe(true)
  expect(validateSpec(restored).valid).toBe(true)
  expect(restored.elements.metric).toEqual(preset.elements.metric)
  expect(preset.elements.trend.props.range).toBe('30d')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  onTestFinished(() => {
    root.unmount()
    host.remove()
  })
  root.render(
    <ThemeProvider>
      <JSONUIProvider registry={registry}>
        <Renderer registry={registry} spec={restored} />
      </JSONUIProvider>
    </ThemeProvider>,
  )
  await expect.element(page.getByText('管理操作', { exact: true })).toBeVisible()
  await expect
    .poll(() => host.querySelectorAll('.recharts-area-curve').length)
    .toBeGreaterThanOrEqual(2)
  await expect
    .element(page.getByRole('button', { name: '近 7 天' }))
    .toHaveAttribute('aria-pressed', 'true')
  const month = page.getByRole('button', { name: '近 30 天' })
  await month.click()
  await expect.element(month).toHaveAttribute('aria-pressed', 'true')
})

test('未知组件和非法周期由目录拒绝，引用缺失由结构校验拒绝', () => {
  for (const [path, value] of [
    ['/elements/trend/type', 'Unknown'],
    ['/elements/trend/props/range', '1d'],
  ] as const) {
    const draft = applySpecPatch(structuredClone(preset), { op: 'replace', path, value })
    expect(catalog.validate(draft).success).toBe(false)
  }
  const incomplete = applySpecPatch(structuredClone(preset), {
    op: 'remove',
    path: '/elements/trend',
  })
  expect(validateSpec(incomplete).valid).toBe(false)
  expect(validateSpec(preset).valid).toBe(true)
})
