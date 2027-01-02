import { useDebouncer } from '@tanstack/react-pacer'
import {
  useLayoutEffect,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
} from 'react'

interface SearchDraft {
  readonly base: string
  readonly text: string
  readonly composing: boolean
}

/** 输入立即回显，只在停输或明确提交时更新用于查询的关键词。 */
export function useSearchInput(value: string, onChange: (value: string) => void, delay = 250) {
  const [draft, setDraft] = useState<SearchDraft | null>(null)
  if (draft && draft.base !== value) {
    // 路由和页面重置可以直接更新关键词，不能被尚未提交的输入覆盖。
    setDraft(null)
  }

  const debouncer = useDebouncer(
    (text: string) => {
      setDraft(null)
      onChange(text)
    },
    { wait: delay },
  )

  useLayoutEffect(() => {
    if (!draft || draft.base !== value || draft.composing || draft.text === value) {
      return
    }
    debouncer.maybeExecute(draft.text)
    return debouncer.cancel
  }, [debouncer, delay, draft, value])

  function submit(text: string) {
    debouncer.cancel()
    setDraft(null)
    if (text !== value) {
      onChange(text)
    }
  }

  function update(text: string, composing = false) {
    if (composing || (delay > 0 && text !== '' && text !== value)) {
      setDraft({ base: value, text, composing })
    } else {
      submit(text)
    }
  }

  return {
    inputProps: {
      value: draft?.text ?? value,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        update(event.currentTarget.value, draft?.composing)
      },
      onCompositionStart: (event: CompositionEvent<HTMLInputElement>) => {
        update(event.currentTarget.value, true)
      },
      onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
        update(event.currentTarget.value)
      },
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        if (
          event.key !== 'Enter' ||
          draft?.composing ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        ) {
          return
        }
        event.preventDefault()
        submit(event.currentTarget.value)
      },
    },
    clear: () => submit(''),
    flush: () => {
      if (draft && !draft.composing && draft.base === value) {
        submit(draft.text)
      }
    },
  }
}
