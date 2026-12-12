import './rich-text.css'

import { EditorContent, useEditor } from '@tiptap/react'
import { useEffect, useRef } from 'react'

import { richTextExtensions } from './markdown'

export default function RichTextContent({
  value,
  onReady,
}: {
  readonly value: string
  readonly onReady?: () => void
}) {
  const editor = useEditor(
    {
      extensions: richTextExtensions,
      content: value,
      contentType: 'markdown',
      editable: false,
      immediatelyRender: false,
      editorProps: { attributes: { class: 'rich-text break-words', role: 'document' } },
    },
    [value],
  )

  // immediatelyRender 关闭时首次挂载还没有正文，等编辑器就绪后再通知阅读方。
  const notified = useRef<typeof editor>(null)
  useEffect(() => {
    if (editor && !editor.isDestroyed && onReady && notified.current !== editor) {
      notified.current = editor
      onReady()
    }
  }, [editor, onReady])

  return <EditorContent editor={editor} />
}
