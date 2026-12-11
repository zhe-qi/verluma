import { Can } from '@/components/can'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { InboxList } from '@/features/system/notifications/inbox-list'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Check, UsersRound, X } from 'lucide-react'
import { useState } from 'react'

type Choice = { id: string; name: string }

type DirectoryProps =
  | { kind: 'role'; value: string; onChange: (value: string) => void }
  | { kind: 'people'; value: readonly string[]; onChange: (value: string[]) => void }

function nextPage(page: { pagination: { page: number; totalPages: number } }) {
  return page.pagination.page < page.pagination.totalPages ? page.pagination.page + 1 : undefined
}

function DirectoryChoices({
  kind,
  selected,
  onSelect,
}: {
  kind: DirectoryProps['kind']
  selected: ReadonlyMap<string, string>
  onSelect: (item: Choice) => void
}) {
  const [keyword, setKeyword] = useState('')
  const input = (page: number) => ({
    page,
    pageSize: 20,
    keyword: keyword.trim() || undefined,
    status: 'active' as const,
  })
  const listRoles = useInfiniteQuery({
    ...orpc.roles.list.infiniteOptions({ input, initialPageParam: 1, getNextPageParam: nextPage }),
    enabled: kind === 'role',
  })
  const listUsers = useInfiniteQuery({
    ...orpc.users.list.infiniteOptions({ input, initialPageParam: 1, getNextPageParam: nextPage }),
    enabled: kind === 'people',
  })

  return (
    <>
      <TableSearchInput
        value={keyword}
        onChange={setKeyword}
        placeholder={
          kind === 'role' ? m.approval_flow_role_search() : m.approvals_workflow_user_search()
        }
      />
      <InboxList<Choice>
        active
        query={kind === 'role' ? listRoles : listUsers}
        estimatedRowHeight={40}
        emptyLabel={
          kind === 'role' ? m.approvals_workflow_role_empty() : m.approvals_workflow_people_empty()
        }
        renderItem={(item) => (
          <Button
            type="button"
            variant="ghost"
            className="w-full justify-start"
            aria-pressed={selected.has(item.id)}
            onClick={() => onSelect(item)}
          >
            <Check className={selected.has(item.id) ? 'opacity-100' : 'opacity-0'} />
            <span className="truncate">{item.name}</span>
          </Button>
        )}
      />
    </>
  )
}

export function DirectoryPicker(props: DirectoryProps) {
  const { kind } = props
  const [open, setOpen] = useState(false)
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [selected, setSelected] = useState<ReadonlyMap<string, string>>(() => new Map())
  const ids = kind === 'role' ? (props.value ? [props.value] : []) : props.value
  const permission = kind === 'role' ? 'role:read' : 'user:read'
  const pickerLabel =
    kind === 'role' ? m.approvals_workflow_choose_role() : m.approval_flow_pick_reviewers()
  const preview = ids
    .slice(0, 2)
    .map((id) => labels.get(id) ?? id)
    .join(', ')

  function pick(item: Choice) {
    if (kind === 'role') {
      setLabels(new Map([[item.id, item.name]]))
      props.onChange(item.id)
      setOpen(false)
      return
    }
    setSelected((current) => {
      const updated = new Map(current)
      if (updated.has(item.id)) {
        updated.delete(item.id)
      } else {
        updated.set(item.id, item.name)
      }
      return updated
    })
  }

  return (
    <div className="space-y-2">
      <Can
        permission={permission}
        fallback={
          <p className="text-muted-foreground text-xs">
            {kind === 'role'
              ? m.approvals_workflow_role_permission()
              : m.approvals_workflow_people_permission()}
          </p>
        }
      >
        <Button
          type="button"
          variant="outline"
          aria-haspopup="dialog"
          onClick={() => {
            setSelected(new Map(ids.map((id) => [id, labels.get(id) ?? id])))
            setOpen(true)
          }}
        >
          <UsersRound />
          {pickerLabel}
        </Button>
        {open && (
          <Dialog open onOpenChange={setOpen}>
            <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>{pickerLabel}</DialogTitle>
              </DialogHeader>
              <DirectoryChoices kind={kind} selected={selected} onSelect={pick} />
              {kind === 'people' && (
                <>
                  {selected.size > 0 && (
                    <div className="space-y-1">
                      <p className="text-muted-foreground text-xs">
                        {m.approvals_workflow_people_selected()}
                      </p>
                      <div className="max-h-32 overflow-y-auto">
                        {[...selected].map(([id, name]) => (
                          <Button
                            key={id}
                            type="button"
                            variant="ghost"
                            size="xs"
                            aria-label={m.approvals_workflow_people_remove({ person: name })}
                            onClick={() => pick({ id, name })}
                          >
                            <X />
                            <span className="truncate">{name}</span>
                          </Button>
                        ))}
                      </div>
                    </div>
                  )}
                  <DialogFooter>
                    <Button
                      type="button"
                      disabled={selected.size > 250}
                      onClick={() => {
                        setLabels(selected)
                        props.onChange([...selected.keys()])
                        setOpen(false)
                      }}
                    >
                      {m.approval_flow_reviewer_apply()}
                    </Button>
                  </DialogFooter>
                </>
              )}
            </DialogContent>
          </Dialog>
        )}
      </Can>
      {preview && (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          {preview}
          {ids.length > 2 && ` · +${ids.length - 2}`}
        </p>
      )}
    </div>
  )
}
