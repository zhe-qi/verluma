import { orpcClient } from '@/lib/orpc'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, onTestFinished, test, vi } from 'vitest'

import { useComposerPrediction } from './use-composer-prediction'

vi.mock('@/lib/orpc', () => ({
  orpcClient: { ai: { predictMessage: vi.fn<typeof orpcClient.ai.predictMessage>() } },
}))

const conversationId = '0195b4e2-0000-7000-8000-000000000001'
const messageId = '0195b4e2-0000-7000-8000-000000000002'

function Composer({ visibleMessageId }: { visibleMessageId?: string }) {
  const prediction = useComposerPrediction({
    available: true,
    conversationId,
    pathname: '/dashboard',
    visibleMessageId,
  })
  return (
    <button
      type="button"
      onClick={() => prediction.finish(conversationId, visibleMessageId ?? messageId)}
    >
      {prediction.text}
    </button>
  )
}

test('只在回复可见后请求一次预测，刷新历史取消后仅在新一轮恢复预测', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  onTestFinished(() => root.unmount())
  const predict = vi.mocked(orpcClient.ai.predictMessage)
  const delayed = Promise.withResolvers<{ prediction: string }>()
  predict.mockReturnValueOnce(delayed.promise).mockResolvedValue({ prediction: '新一轮建议' })
  const render = (visibleMessageId?: string) =>
    flushSync(() => root.render(<Composer visibleMessageId={visibleMessageId} />))
  const finish = () => flushSync(() => host.querySelector('button')!.click())
  render()
  finish()
  expect(predict).not.toHaveBeenCalled()
  render(messageId)
  expect(predict).toHaveBeenCalledTimes(1)
  const signal = predict.mock.calls[0]![1]?.signal
  expect(signal?.aborted).toBe(false)
  render()
  expect(signal?.aborted).toBe(true)
  render(messageId)
  expect(predict).toHaveBeenCalledTimes(1)

  const next = crypto.randomUUID()
  render(next)
  finish()
  expect(predict).toHaveBeenCalledTimes(2)
  expect(predict.mock.calls[1]![0]).toMatchObject({ conversationId, messageId: next })
  // 上一轮即使忽略取消并晚于本轮返回，也不能覆盖新建议。
  delayed.resolve({ prediction: '过期建议' })
  await expect.poll(() => host.textContent).toBe('新一轮建议')
})
