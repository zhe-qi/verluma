import { expect, it } from 'vitest'

import { createObjectStore } from './object-store'

it('局部更新保留操作和其他字段，订阅只收到变更前后的快照', () => {
  const store = createObjectStore<{ count: number; open: boolean; increment: () => void }>(
    (set, get) => ({
      count: 0,
      open: true,
      increment: () => set({ count: get().count + 1 }),
    }),
  )
  const changes: number[][] = []
  const stop = store.subscribe((current, previous) => {
    changes.push([previous.count, current.count])
  })
  store.getState().increment()
  store.setState((state) => state)
  store.setState(({ count }) => ({ count: count + 1 }))
  stop()
  store.getState().increment()

  expect(changes).toEqual([
    [0, 1],
    [1, 2],
  ])
  expect(store.getState()).toMatchObject({ count: 3, open: true })
})
