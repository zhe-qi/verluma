import { describe, expect, it } from 'vitest'

import { acceptReceipt, resolveGoal } from './logic.ts'

describe('字典任务的目标和回执', () => {
  const order = { code: 'order_status', name: '订单状态', prefill: true }
  it('明确的完整编码、约定的名称和人工补充均可使用', () => {
    expect(resolveGoal('订单状态，没有就预填', order)).toEqual(order)
    const code = 'Sales_12.order-state:raw'
    expect(resolveGoal('查询 ' + code, { ...order, code, prefill: false })).toEqual({
      code,
      name: null,
      prefill: false,
    })
    expect(acceptReceipt({ type: 'clarify' }, { type: 'clarified', code, name: '新名称' })).toEqual(
      { kind: 'lookup', code, name: '新名称' },
    )
  })

  it('只补全明确配对的字典名称，不猜测其他编码或多个候选', () => {
    const proposal = { code: 'refund_status', name: null, prefill: true }
    for (const intent of [
      '帮我查一下退款状态（refund_status），没有就预填好新增类型表单，不要保存。',
      '退款状态 (refund_status)',
    ]) {
      expect(resolveGoal(intent, proposal)).toEqual({ ...proposal, name: '退款状态' })
    }
    expect(resolveGoal('查询 refund_status', proposal)).toEqual(proposal)
    expect(resolveGoal('退款状态（other_status）', proposal)?.name).toBeNull()
    expect(resolveGoal('退款（refund_status）或退货（refund_status）', proposal)?.name).toBeNull()
    expect(resolveGoal('退款（refund_status）或退货（return_status）', proposal)?.code).toBeNull()
  })

  it.each([
    '查订单状态（trade_status），缺失时填好',
    '查订单状态 order_status 或 record_status',
    '查 order_status_history',
    '查 PRE_order_status',
    '查 ORDER_STATUS',
  ])('编码冲突、多个候选或子串命中都要先澄清 %s', (intent) => {
    expect(resolveGoal(intent, order)?.code).toBeNull()
  })

  it('不从文本、超出白名单的参数或模型虚构的名称提取动作', () => {
    expect(resolveGoal('订单状态', JSON.stringify(order))).toBeNull()
    expect(resolveGoal('订单状态', { ...order, submit: true })).toBeNull()
    expect(resolveGoal('帮我填 order_status', order)).toEqual({ ...order, name: null })
  })

  it('页面只能回报当前等待的结果，取消后不能继续操作', () => {
    const code = 'order_status'
    const opened = { type: 'opened', id: 'a' } as const
    expect(acceptReceipt({ type: 'open', code, id: 'b' }, opened)).toEqual({ kind: 'reject' })
    const waiting = { type: 'awaitSave', code } as const
    expect(acceptReceipt(waiting, opened)).toEqual({ kind: 'reject' })
    expect(acceptReceipt(waiting, { type: 'saved', id: 'a' })).toEqual({
      kind: 'verify',
      id: 'a',
      code,
    })
    const cancelled = { type: 'done', result: 'cancelled' } as const
    expect(acceptReceipt(waiting, { type: 'cancelled' })).toEqual({
      kind: 'advance',
      action: cancelled,
    })
    expect(acceptReceipt(cancelled, { type: 'saved', id: 'a' })).toEqual({ kind: 'reject' })
  })
})
