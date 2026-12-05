import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { m } from '@/paraglide/messages.js'
import { Toolbar } from '@base-ui/react/toolbar'
import type { Editor } from '@tiptap/core'
import { useEditorState } from '@tiptap/react'
import { Link2 } from 'lucide-react'
import { useState } from 'react'

import { isRichTextLinkAllowed } from './markdown'

export function RichTextLink({ editor }: { readonly editor: Editor }) {
  const [open, setOpen] = useState(false)
  const [href, setHref] = useState('')
  const { active, disabled } = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const active = current.isActive('link')
      return {
        active,
        disabled: !current.can().setMark('link') || (!active && current.state.selection.empty),
      }
    },
  })
  const link = href.trim()
  const invalid = link.length > 0 && !isRichTextLinkAllowed(link)

  function applyLink() {
    if (link && !invalid) {
      editor.chain().focus().extendMarkRange('link').setLink({ href: link }).run()
      setOpen(false)
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setHref(String(editor.getAttributes('link').href ?? ''))
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger
        render={<Toolbar.Button render={<Button type="button" variant="ghost" size="icon-sm" />} />}
        aria-label={m.rich_text_link()}
        title={m.rich_text_link()}
        disabled={disabled && !open}
        aria-pressed={active}
        className="aria-pressed:bg-muted aria-pressed:text-foreground"
        onMouseDown={(event) => event.preventDefault()}
      >
        <Link2 aria-hidden />
      </PopoverTrigger>
      <PopoverContent aria-label={m.rich_text_link()} align="start" finalFocus={false}>
        <Input
          aria-label={m.rich_text_link_url()}
          aria-invalid={invalid}
          placeholder="https://"
          value={href}
          onChange={(event) => setHref(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              applyLink()
            }
          }}
        />
        {invalid && <p className="text-destructive text-xs">{m.rich_text_link_invalid()}</p>}
        <div className="flex justify-end gap-2">
          {active && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                editor.chain().focus().extendMarkRange('link').unsetLink().run()
                setOpen(false)
              }}
            >
              {m.rich_text_link_remove()}
            </Button>
          )}
          <Button type="button" size="sm" disabled={!link || invalid} onClick={applyLink}>
            {m.rich_text_link_apply()}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
