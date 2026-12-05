import './rich-text.css'

import { EditorContent, useEditor } from '@tiptap/react'

import { richTextExtensions } from './markdown'

export default function RichTextContent({ value }: { readonly value: string }) {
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

  return <EditorContent editor={editor} />
}
