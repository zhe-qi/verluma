import { useState } from 'react'

type EditorState<T> =
  | { kind: 'closed'; entity: T | null }
  | { kind: 'create'; entity: null }
  | { kind: 'edit'; entity: T }

export function useEditorDialog<T extends object>() {
  const [state, setState] = useState<EditorState<T>>({ kind: 'closed', entity: null })

  return {
    open: state.kind !== 'closed',
    editing: state.entity,
    create: () => setState({ kind: 'create', entity: null }),
    edit: (entity: T) => setState({ kind: 'edit', entity }),
    // 退场时保留标题与表单内容，下次打开时整体替换。
    close: () => setState((current) => ({ kind: 'closed', entity: current.entity })),
  }
}
