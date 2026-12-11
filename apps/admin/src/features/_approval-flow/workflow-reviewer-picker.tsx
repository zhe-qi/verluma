import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { m } from '@/paraglide/messages.js'
import { ChevronLeft, ChevronRight, UsersRound } from 'lucide-react'
import { useId, useState } from 'react'

import { directoryReviewers, type ReviewerId } from './workflow-directory'
import { departmentLabels, reviewerLabel } from './workflow-labels'

const PAGE_SIZE = 10

export function WorkflowReviewerPicker({
  value,
  onChange,
}: {
  value: readonly ReviewerId[]
  onChange: (value: ReviewerId[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<ReviewerId>>(() => new Set())
  const [query, setQuery] = useState('')
  const [onlySelected, setOnlySelected] = useState(false)
  const [page, setPage] = useState(1)
  const id = useId()

  function openPicker() {
    setSelected(new Set(value))
    setQuery('')
    setOnlySelected(false)
    setPage(1)
    setOpen(true)
  }

  const options = directoryReviewers.map((member) => ({
    id: member.id,
    label: reviewerLabel(member.id),
    detail: departmentLabels[member.department](),
  }))
  const knownIds = new Set(options.map((option) => option.id))
  // 导入的失效成员也可在选择器里看到并移除。
  for (const reviewer of selected) {
    if (!knownIds.has(reviewer)) {
      options.push({ id: reviewer, label: reviewer, detail: m.approval_flow_unknown_reviewer() })
    }
  }
  const search = query.trim().toLocaleLowerCase()
  const matches = options.filter(
    (member) =>
      (!onlySelected || selected.has(member.id)) &&
      `${member.label} ${member.id} ${member.detail}`.toLocaleLowerCase().includes(search),
  )
  const total = Math.max(1, Math.ceil(matches.length / PAGE_SIZE))
  const currentPage = Math.min(page, total)
  const visible = matches.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  function toggle(reviewer: ReviewerId) {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(reviewer)) {
        next.delete(reviewer)
      } else {
        next.add(reviewer)
      }
      return next
    })
  }

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        className="w-full justify-start"
        aria-haspopup="dialog"
        onClick={openPicker}
      >
        <UsersRound />
        {value.length
          ? m.approval_flow_change_reviewers({ count: value.length })
          : m.approval_flow_pick_reviewers()}
      </Button>
      {value.length > 0 && (
        <p className="text-muted-foreground truncate text-xs">
          {value.slice(0, 2).map(reviewerLabel).join('、')}
          {value.length > 2 && ` ${m.approval_flow_reviewer_overflow({ count: value.length })}`}
        </p>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{m.approval_flow_pick_reviewers()}</DialogTitle>
            <DialogDescription>{m.approval_flow_picker_description()}</DialogDescription>
          </DialogHeader>
          <TableSearchInput
            value={query}
            debounceMs={0}
            className="sm:w-full"
            placeholder={m.approval_flow_reviewer_search()}
            onChange={(value) => {
              setQuery(value)
              setPage(1)
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs tabular-nums" role="status">
              {m.approval_flow_reviewer_selected({ count: selected.size })} ·{' '}
              {m.approval_flow_reviewer_results({ count: matches.length })}
            </p>
            <Label htmlFor={`${id}-selected`}>
              <Checkbox
                id={`${id}-selected`}
                checked={onlySelected}
                onCheckedChange={(checked) => {
                  setOnlySelected(checked)
                  setPage(1)
                }}
              />
              {m.approval_flow_reviewer_show_selected()}
            </Label>
          </div>
          <ul className="max-h-[38dvh] min-h-30 divide-y overflow-y-auto rounded-lg border">
            {visible.length ? (
              visible.map((member) => (
                <li key={member.id}>
                  <Label htmlFor={`${id}-${member.id}`} className="gap-3 px-3 py-2.5">
                    <Checkbox
                      id={`${id}-${member.id}`}
                      checked={selected.has(member.id)}
                      onCheckedChange={() => toggle(member.id)}
                    />
                    <span className="min-w-0">
                      <span className="block truncate">{member.label}</span>
                      <span className="text-muted-foreground block truncate text-xs font-normal">
                        {member.detail} · {member.id.toUpperCase()}
                      </span>
                    </span>
                  </Label>
                </li>
              ))
            ) : (
              <li className="text-muted-foreground px-3 py-6 text-center text-sm">
                {m.approval_flow_reviewer_no_results()}
              </li>
            )}
          </ul>
          <div className="flex items-center justify-between gap-2">
            <p className="text-muted-foreground text-xs tabular-nums">
              {m.approval_flow_reviewer_pages({ page: currentPage, total })}
            </p>
            <div className="flex gap-1">
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={m.ui_pagination_previous()}
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label={m.ui_pagination_next()}
                disabled={currentPage >= total}
                onClick={() => setPage(currentPage + 1)}
              >
                <ChevronRight />
              </Button>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {m.common_cancel()}
            </Button>
            <Button
              type="button"
              onClick={() => {
                onChange([...selected])
                setOpen(false)
              }}
            >
              {m.approval_flow_reviewer_apply()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
