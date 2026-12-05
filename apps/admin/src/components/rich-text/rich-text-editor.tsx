import './rich-text.css'

import { cn } from '@/lib/utils'
import { EditorContent, useEditor } from '@tiptap/react'
import { useEffect, useRef } from 'react'

import { richTextExtensions } from './markdown'
import { RichTextToolbar } from './rich-text-toolbar'

interface RichTextEditorProps {
  readonly value: string
  readonly onChange: (value: string) => void
  readonly onBlur: () => void
  readonly placeholder: string
  readonly id?: string
  readonly 'aria-label': string
  readonly 'aria-describedby'?: string
  readonly 'aria-invalid'?: boolean
}

export function RichTextEditor({
  value,
  onChange,
  onBlur,
  placeholder,
  id,
  'aria-label': label,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: RichTextEditorProps) {
  const lastValue = useRef(value)
  const editor = useEditor({
    extensions: richTextExtensions,
    content: value,
    contentType: 'markdown',
    immediatelyRender: false,
    onUpdate: ({ editor: current }) => {
      const markdown = current.getText().trim() ? current.getMarkdown() : ''
      lastValue.current = markdown
      onChange(markdown)
    },
    onBlur: () => onBlur(),
  })

  useEffect(() => {
    if (editor && value !== lastValue.current) {
      // 表单重置时回填正文，输入时保留编辑器自己的选区和撤销历史。
      editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false })
      lastValue.current = value
    }
  }, [editor, value])

  useEffect(() => {
    editor?.setOptions({
      editorProps: {
        attributes: {
          class: 'rich-text rich-text-editable min-h-40 break-words px-3 py-2.5 outline-none',
          ...(id && { id }),
          'aria-label': label,
          'aria-multiline': 'true',
          'aria-invalid': String(Boolean(invalid)),
          ...(describedBy && { 'aria-describedby': describedBy }),
          'aria-placeholder': placeholder,
          'data-placeholder': placeholder,
        },
      },
    })
  }, [editor, id, label, describedBy, invalid, placeholder])

  return (
    <div
      className={cn(
        'border-input focus-within:border-ring focus-within:ring-ring/30 min-w-0 overflow-hidden rounded-lg border focus-within:ring-2',
        invalid &&
          'border-destructive focus-within:border-destructive focus-within:ring-destructive/20',
      )}
    >
      {editor && <RichTextToolbar editor={editor} />}
      <EditorContent editor={editor} className="max-h-72 min-h-40 overflow-y-auto" />
    </div>
  )
}
