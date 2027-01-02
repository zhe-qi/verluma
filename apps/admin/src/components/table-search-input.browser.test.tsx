import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'

import { TableSearchInput } from './table-search-input'

function setup() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const change = vi.fn<(value: string) => void>()
  const render = (value: string, delay = 250) =>
    flushSync(() =>
      root.render(<TableSearchInput value={value} onChange={change} debounceMs={delay} />),
    )
  render('')
  const input = host.querySelector('input')!
  const send = (event: Event) => flushSync(() => input.dispatchEvent(event))
  const type = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    send(new InputEvent('input', { bubbles: true }))
  }
  return {
    change,
    render,
    input,
    send,
    type,
    host,
    [Symbol.dispose]() {
      root.unmount()
      host.remove()
      vi.useRealTimers()
    },
  }
}

test('连续输入只提交最后一次，外部重置取消草稿，零延迟立即生效', () => {
  using view = setup()
  view.type('a')
  vi.advanceTimersByTime(200)
  view.type('ab')
  expect(view.input.value).toBe('ab')
  vi.advanceTimersByTime(249)
  expect(view.change).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(view.change.mock.calls).toEqual([['ab']])
  view.render('ab')
  view.type('abc')
  view.render('重置')
  vi.advanceTimersByTime(300)
  expect(view.input.value).toBe('重置')
  view.render('重置', 0)
  view.type('立即')
  expect(view.change.mock.calls).toEqual([['ab'], ['立即']])
})

test('输入法合成期间不提交，回车、失焦、清空立即提交且不重复', () => {
  using view = setup()
  const enter = () => view.send(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  view.send(new CompositionEvent('compositionstart', { bubbles: true }))
  view.type('zhong')
  enter()
  vi.advanceTimersByTime(300)
  expect(view.change).not.toHaveBeenCalled()
  view.type('中')
  view.send(new CompositionEvent('compositionend', { bubbles: true }))
  enter()
  view.render('中')
  view.type('中文')
  view.send(new FocusEvent('focusout', { bubbles: true }))
  view.render('中文')
  view.type('中文搜索')
  flushSync(() => view.host.querySelector('button')!.click())
  expect(view.change.mock.calls).toEqual([['中'], ['中文'], ['']])
  vi.advanceTimersByTime(300)
  expect(view.change).toHaveBeenCalledTimes(3)
})
