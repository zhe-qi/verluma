import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { m } from '@/paraglide/messages.js'
import { Bookmark, Check, Ellipsis, Star, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'

import { savedUsersViewNameLimit, type SavedUsersView, type SavedUsersViews } from './saved-views'

interface SavedViewsControlProps {
  readonly saved: SavedUsersViews
  readonly activeName: string | undefined
  readonly onApply: (view: SavedUsersView | undefined) => void
  readonly onSave: (name: string) => void
  readonly onDefaultChange: (name: string | undefined) => void
  readonly onRemove: (name: string) => void
}

export function SavedViewsControl({
  saved,
  activeName,
  onApply,
  onSave,
  onDefaultChange,
  onRemove,
}: SavedViewsControlProps) {
  const [name, setName] = useState('')
  const nameId = useId()
  const descriptionId = `${nameId}-description`
  const errorId = `${nameId}-error`
  const trimmedName = name.trim()
  const duplicate = saved.views.some(
    (view) => view.name.toLowerCase() === trimmedName.toLowerCase(),
  )
  const viewButtonClass =
    'min-h-8 min-w-0 flex-1 justify-start gap-2 rounded-md px-2 font-normal aria-pressed:bg-muted aria-pressed:font-medium'

  return (
    <div className="flex flex-col gap-3">
      {saved.views.length === 0 ? (
        <p className="text-muted-foreground flex min-h-9 items-center gap-2 text-sm">
          <Bookmark aria-hidden className="size-4 shrink-0" />
          {m.users_saved_views_empty()}
        </p>
      ) : (
        <ul aria-label={m.list_display_saved_views()} className="space-y-0.5">
          <li className="flex">
            <Button
              type="button"
              variant="ghost"
              className={viewButtonClass}
              aria-pressed={activeName === undefined}
              onClick={() => onApply(undefined)}
            >
              <span className="grid size-4 shrink-0 place-items-center">
                {activeName === undefined ? <Check aria-hidden /> : null}
              </span>
              {m.users_saved_views_base()}
            </Button>
          </li>
          {saved.views.map((view) => {
            const isDefault = saved.defaultName === view.name
            return (
              <li key={view.name} className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  className={viewButtonClass}
                  aria-pressed={activeName === view.name}
                  aria-description={
                    isDefault ? m.users_saved_views_default({ name: view.name }) : undefined
                  }
                  onClick={() => onApply(view)}
                >
                  <span className="grid size-4 shrink-0 place-items-center">
                    {activeName === view.name ? <Check aria-hidden /> : null}
                  </span>
                  <span className="min-w-0 truncate" title={view.name}>
                    {view.name}
                  </span>
                  {isDefault ? (
                    <Star
                      aria-hidden
                      className="text-muted-foreground ms-auto size-3.5 fill-current"
                    />
                  ) : null}
                </Button>
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon" className="text-muted-foreground" />
                    }
                    aria-label={m.users_saved_views_actions({ name: view.name })}
                  >
                    <Ellipsis aria-hidden />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-auto min-w-36">
                    <DropdownMenuItem
                      onClick={() => onDefaultChange(isDefault ? undefined : view.name)}
                    >
                      <Star aria-hidden />
                      {isDefault
                        ? m.users_saved_views_clear_default()
                        : m.users_saved_views_set_default()}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onClick={() => onRemove(view.name)}>
                      <Trash2 aria-hidden />
                      {m.users_saved_views_remove()}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            )
          })}
        </ul>
      )}
      <form
        className="border-border space-y-2 border-t pt-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (trimmedName && !duplicate) {
            onSave(trimmedName)
            setName('')
          }
        }}
      >
        <div className="space-y-0.5">
          <p className="font-medium">{m.users_saved_views_save_current()}</p>
          <p id={descriptionId} className="text-muted-foreground text-xs">
            {m.users_saved_views_save_description()}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            aria-label={m.users_saved_views_name()}
            aria-describedby={duplicate ? `${descriptionId} ${errorId}` : descriptionId}
            aria-invalid={duplicate || undefined}
            maxLength={savedUsersViewNameLimit}
            placeholder={m.users_saved_views_name()}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" disabled={!trimmedName || duplicate}>
            {m.settings_save()}
          </Button>
        </div>
        {duplicate ? (
          <p id={errorId} className="text-destructive text-xs" role="status">
            {m.users_saved_views_duplicate()}
          </p>
        ) : null}
      </form>
    </div>
  )
}
