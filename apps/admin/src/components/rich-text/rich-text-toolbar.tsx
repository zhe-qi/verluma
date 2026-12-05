import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Toolbar } from '@base-ui/react/toolbar'
import type { ChainedCommands, Editor } from '@tiptap/core'
import { useEditorState } from '@tiptap/react'
import {
  Bold,
  CodeXml,
  Heading2,
  Italic,
  List,
  ListOrdered,
  Redo2,
  Strikethrough,
  TextQuote,
  Undo2,
  type LucideIcon,
} from 'lucide-react'

import { RichTextLink } from './rich-text-link'

interface ToolbarAction {
  readonly icon: LucideIcon
  readonly label: () => string
  readonly apply: (chain: ChainedCommands) => ChainedCommands
  readonly isActive?: (editor: Editor) => boolean
}

// 改编自 Tiptap UI Components 的 MarkButton 等控件，外观和键盘导航复用管理台的 Base UI。
const formatActions: readonly ToolbarAction[] = [
  {
    icon: Heading2,
    label: m.rich_text_heading,
    apply: (chain) => chain.toggleHeading({ level: 2 }),
    isActive: (editor) => editor.isActive('heading', { level: 2 }),
  },
  {
    icon: Bold,
    label: m.rich_text_bold,
    apply: (chain) => chain.toggleMark('bold'),
    isActive: (editor) => editor.isActive('bold'),
  },
  {
    icon: Italic,
    label: m.rich_text_italic,
    apply: (chain) => chain.toggleMark('italic'),
    isActive: (editor) => editor.isActive('italic'),
  },
  {
    icon: Strikethrough,
    label: m.rich_text_strike,
    apply: (chain) => chain.toggleMark('strike'),
    isActive: (editor) => editor.isActive('strike'),
  },
  {
    icon: CodeXml,
    label: m.rich_text_code,
    apply: (chain) => chain.toggleMark('code'),
    isActive: (editor) => editor.isActive('code'),
  },
  {
    icon: List,
    label: m.rich_text_bullet_list,
    apply: (chain) => chain.toggleBulletList(),
    isActive: (editor) => editor.isActive('bulletList'),
  },
  {
    icon: ListOrdered,
    label: m.rich_text_ordered_list,
    apply: (chain) => chain.toggleOrderedList(),
    isActive: (editor) => editor.isActive('orderedList'),
  },
  {
    icon: TextQuote,
    label: m.rich_text_quote,
    apply: (chain) => chain.toggleBlockquote(),
    isActive: (editor) => editor.isActive('blockquote'),
  },
]

const historyActions: readonly ToolbarAction[] = [
  { icon: Undo2, label: m.rich_text_undo, apply: (chain) => chain.undo() },
  { icon: Redo2, label: m.rich_text_redo, apply: (chain) => chain.redo() },
]

function ActionButton({
  editor,
  action,
}: {
  readonly editor: Editor
  readonly action: ToolbarAction
}) {
  const { disabled, pressed } = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      disabled: !action.apply(current.can().chain()).run(),
      pressed: action.isActive?.(current),
    }),
  })
  const Icon = action.icon
  const label = action.label()

  return (
    <Toolbar.Button
      render={<Button type="button" variant="ghost" size="icon-sm" />}
      aria-label={label}
      title={label}
      disabled={disabled}
      aria-pressed={pressed}
      className="aria-pressed:bg-muted aria-pressed:text-foreground"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => action.apply(editor.chain().focus()).run()}
    >
      <Icon aria-hidden />
    </Toolbar.Button>
  )
}

export function RichTextToolbar({ editor }: { readonly editor: Editor }) {
  return (
    <Toolbar.Root
      aria-label={m.rich_text_toolbar()}
      className="border-border bg-muted/25 text-muted-foreground flex flex-wrap items-center gap-1 border-b p-1.5"
    >
      {formatActions.map((action) => (
        <ActionButton key={action.label()} editor={editor} action={action} />
      ))}
      <RichTextLink editor={editor} />
      <Toolbar.Separator className="bg-border mx-0.5 h-4 w-px" />
      {historyActions.map((action) => (
        <ActionButton key={action.label()} editor={editor} action={action} />
      ))}
    </Toolbar.Root>
  )
}
