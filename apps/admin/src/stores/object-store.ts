import { createStore, useSelector } from '@tanstack/react-store'

type Patch<T> = Partial<T> | ((state: T) => Partial<T>)

// 对象状态按字段更新，保留未改动的字段和操作函数。
export function createObjectStore<T extends object>(
  initialize: (set: (patch: Patch<T>) => void, get: () => T) => T,
) {
  function setState(patch: Patch<T>) {
    store.setState((state) => {
      const next = typeof patch === 'function' ? patch(state) : patch
      return next === state ? state : { ...state, ...next }
    })
  }

  function getState(): T {
    return store.get()
  }

  const store = createStore<T>(initialize(setState, getState))

  function useSnapshot<S = T>(selector?: (state: T) => S) {
    return useSelector(store, selector)
  }

  function subscribe(listener: (current: T, previous: T) => void) {
    let previous = store.get()
    const subscription = store.subscribe((current) => {
      const before = previous
      previous = current
      listener(current, before)
    })
    return () => subscription.unsubscribe()
  }

  return Object.assign(useSnapshot, { getState, setState, subscribe })
}
