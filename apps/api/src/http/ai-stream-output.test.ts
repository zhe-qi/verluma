import { it, expect } from 'vitest'

import { checkedProse, createTurnOutput } from './ai-stream-output.ts'

it.each([
  '可以帮你创建公告',
  '已发布的公告有哪些',
  '你说的‘已导出’是什么意思',
  '我可以帮你创建公告。',
  'I can help you export a file.',
  'I can help you. Here are the steps.',
  '先检查筛选条件，再手动提交。',
  '这是申请理由草稿，尚未提交。',
])('普通说明可以保留 %s', (text) => {
  expect(checkedProse(text)).toBe(text)
})

it.each([
  '我已经导出了',
  '审批通过了',
  '我已**导出**。',
  '审\n批\u200b通过了。',
  '已\n经【导出】文件。',
  'I have exported the file.',
  'I’ve **approved** it.',
  'The request was approved.',
  'I just saved it.',
  'Approval granted.',
  'Export completed.',
  '文件已经生成。',
  '我创建了公告。',
  '我可以帮你创建公告，已经发布。',
])('没有回执时拦截完整声明 %s', (text) => {
  expect(checkedProse(text)).toBe('未收到可核实的操作回执，无法确认操作结果。')
})

it.each(['可以帮你创建公告。', '你说的‘已导出’是什么意思？', '已发布的公告有哪些？'])(
  '逐字分片保留完整的说明和提问，隔离推理中的错误结论 %s',
  (text) => {
    for (const thinking of [true, false]) {
      const visible: string[] = []
      const output = createTurnOutput(
        {
          write(chunk) {
            if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
              visible.push(chunk.delta)
            }
          },
          merge() {},
          onError: undefined,
        },
        { definitions: [], navigationTaskId: undefined },
        false,
      )
      if (thinking) {
        output.forward({ type: 'reasoning-delta', id: 'r', delta: '我已发布公告。' })
      }
      for (const delta of text) {
        output.forward({ type: 'text-delta', id: 'a', delta })
      }
      output.flush(false)
      expect(visible.join('')).toBe(text)
      expect(
        output
          .content()
          .map((part) => part.text)
          .join(''),
      ).toBe(text)
    }
  },
)
