import { Can, evaluateUserPermission } from '@/components/can'
import { RowAction, RowActions } from '@/components/row-actions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { dictQueryOptions } from '@/lib/dict-query'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDictLabel } from '@/lib/preset-labels'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import {
  draggable,
  dropTargetForElements,
  type ElementDropTargetEventBasePayload,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter'
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine'
import { reorder } from '@atlaskit/pragmatic-drag-and-drop/reorder'
import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query'
import { GripVertical, Pencil, Trash2 } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { toast } from 'sonner'

import { isPresetDict, type DictItem } from '@verluma/contract'
import type { OffsetPaginationMeta } from '@verluma/contract/pagination'

type MoveInput = Parameters<typeof orpcClient.dicts.moveItem>[0]
type ItemMove = Omit<Extract<MoveInput, { targetId: string }>, 'dictTypeId'>
type Placement = ItemMove['placement']

interface QueuedMove {
  readonly input: MoveInput
  readonly actorId: string
}

interface DictItemsTableProps {
  readonly dictTypeId: string
  readonly dictCode: string
  readonly items: DictItem[]
  readonly pagination: OffsetPaginationMeta
  readonly onPageChange: (page: number) => void
  readonly editDisabled: boolean
  readonly onEdit: (item: DictItem) => void
  readonly onDelete: (item: DictItem) => void
}

const dictItemDrag = Symbol('dict-item-drag')

function placeItem(items: DictItem[], { id, targetId, placement }: ItemMove) {
  const startIndex = items.findIndex((item) => item.id === id)
  const targetIndex = items.findIndex((item) => item.id === targetId)
  if (startIndex < 0 || targetIndex < 0 || startIndex === targetIndex) {
    return items
  }

  const insertIndex = targetIndex + (placement === 'after' ? 1 : 0)
  const finishIndex = insertIndex > startIndex ? insertIndex - 1 : insertIndex
  if (startIndex === finishIndex) {
    return items
  }

  return reorder({ list: items, startIndex, finishIndex })
}

function pointerPlacement({ self, location }: ElementDropTargetEventBasePayload): Placement {
  const { top, height } = self.element.getBoundingClientRect()
  return location.current.input.clientY < top + height / 2 ? 'before' : 'after'
}

interface DictItemRowProps extends Pick<
  DictItemsTableProps,
  'editDisabled' | 'onEdit' | 'onDelete'
> {
  readonly item: DictItem
  readonly sortable: boolean
  readonly position: number
  readonly total: number
  readonly onMoveTo: (item: DictItem, position: number) => void
  readonly onMove: (move: ItemMove) => void
}

function DictItemRow({
  item,
  sortable,
  position,
  total,
  editDisabled,
  onEdit,
  onDelete,
  onMove,
  onMoveTo,
}: DictItemRowProps) {
  const { id, dictTypeId } = item
  const label = displayDictLabel(item.dictCode, item.value, item.label)
  const rowRef = useRef<HTMLTableRowElement>(null)
  const handleRef = useRef<HTMLButtonElement>(null)
  const [moving, setMoving] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [dropPlacement, setDropPlacement] = useState<Placement | null>(null)
  const moveOnDrop = useEffectEvent(onMove)

  useEffect(() => {
    const element = rowRef.current
    const dragHandle = handleRef.current
    if (!sortable || !element || !dragHandle) {
      return
    }

    const showPlacement = (event: ElementDropTargetEventBasePayload) =>
      setDropPlacement(pointerPlacement(event))

    return combine(
      draggable({
        element,
        dragHandle,
        getInitialData: () => ({ type: dictItemDrag, dictTypeId, id }),
        onDragStart: () => setDragging(true),
        onDrop: () => setDragging(false),
      }),
      dropTargetForElements({
        element,
        canDrop: ({ source }) =>
          source.data.type === dictItemDrag &&
          source.data.dictTypeId === dictTypeId &&
          source.data.id !== id,
        onDragEnter: showPlacement,
        onDrag: showPlacement,
        onDragLeave: () => setDropPlacement(null),
        onDrop: (event) => {
          setDropPlacement(null)
          if (
            event.location.current.dropTargets[0]?.element === element &&
            typeof event.source.data.id === 'string'
          ) {
            moveOnDrop({
              id: event.source.data.id,
              targetId: id,
              placement: pointerPlacement(event),
            })
          }
        },
      }),
    )
  }, [dictTypeId, id, sortable])

  return (
    <TableRow
      ref={rowRef}
      data-drop-placement={sortable ? dropPlacement : undefined}
      className={cn(
        'relative data-[drop-placement]:after:bg-primary data-[drop-placement]:after:pointer-events-none data-[drop-placement]:after:absolute data-[drop-placement]:after:inset-x-0 data-[drop-placement]:after:h-0.5 data-[drop-placement=before]:after:top-0 data-[drop-placement=after]:after:bottom-0',
        sortable && dragging && 'opacity-40',
      )}
    >
      {sortable && (
        <TableCell className="w-10 py-0 ps-2 pe-0">
          <Popover open={moving} onOpenChange={setMoving}>
            <PopoverTrigger
              render={<Button ref={handleRef} variant="ghost" size="icon" />}
              className="text-muted-foreground cursor-grab active:cursor-grabbing"
              aria-label={m.dicts_reorder_item({ label })}
              title={m.dicts_reorder_item({ label })}
            >
              <GripVertical aria-hidden />
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-56"
              aria-label={m.dicts_reorder_item({ label })}
            >
              <form
                className="flex items-end gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  const target = Number(new FormData(event.currentTarget).get('position'))
                  if (target !== position) {
                    onMoveTo(item, target)
                  }
                  setMoving(false)
                }}
              >
                <label className="flex-1 space-y-1 text-xs tabular-nums">
                  {m.dicts_target_position({ total })}
                  <Input
                    type="number"
                    name="position"
                    min={1}
                    max={total}
                    required
                    defaultValue={position}
                  />
                </label>
                <Button type="submit">{m.common_confirm()}</Button>
              </form>
            </PopoverContent>
          </Popover>
        </TableCell>
      )}
      <TableCell className="font-mono text-xs">{item.value}</TableCell>
      <TableCell>{label}</TableCell>
      <TableCell className="text-end tabular-nums">{item.sortOrder}</TableCell>
      <TableCell className="text-end">
        <Can permission="dict:write">
          <RowActions>
            <RowAction
              label={m.dicts_edit_item()}
              icon={Pencil}
              disabled={editDisabled}
              onClick={() => onEdit(item)}
            />
            <Separator orientation="vertical" className="mx-0.5 h-4" />
            <RowAction
              label={m.dicts_delete_item()}
              disabled={isPresetDict(item.dictCode, item.value)}
              icon={Trash2}
              tone="destructive"
              onClick={() => onDelete(item)}
            />
          </RowActions>
        </Can>
      </TableCell>
    </TableRow>
  )
}

function DictItemsTableContent({
  dictTypeId,
  dictCode,
  items,
  pagination,
  onPageChange,
  editDisabled,
  onEdit,
  onDelete,
  sortable,
}: DictItemsTableProps & { readonly sortable: boolean }) {
  const queryClient = useQueryClient()
  const mutationKey = ['dicts', 'moveItem', dictTypeId]
  const moveMutation = useMutation({
    mutationKey,
    networkMode: 'always',
    scope: { id: `dicts.moveItem:${dictTypeId}` },
    mutationFn: ({ input, actorId }: QueuedMove) => {
      const user = useAuthStore.getState().auth.user
      if (user?.id !== actorId || !evaluateUserPermission(user, 'dict:write')) {
        throw new Error(m.auth_missing_permission())
      }
      return orpcClient.dicts.moveItem(input)
    },
    onSettled: async (_data, _error, { actorId }) => {
      if (useAuthStore.getState().auth.user?.id !== actorId) {
        return
      }
      // 网络失败时服务端也可能已经提交，重新读取后才移除这次乐观位移。
      void queryClient.invalidateQueries({ queryKey: dictQueryOptions(dictCode).queryKey })
      await queryClient.invalidateQueries({
        queryKey: orpc.dicts.listItems.key({ input: { dictTypeId } }),
      })
    },
  })
  const pendingMoves = useMutationState({
    filters: { mutationKey, exact: true, status: 'pending' },
    select: (mutation) => mutation.state.variables as QueuedMove,
  })
  const orderedItems = pendingMoves.reduce(
    (ordered, { input }) => ('targetId' in input ? placeItem(ordered, input) : ordered),
    items,
  )
  const canReorder = sortable && pagination.total > 1

  function moveTo(item: DictItem, position: number) {
    const user = useAuthStore.getState().auth.user
    if (!canReorder || !user || !evaluateUserPermission(user, 'dict:write')) {
      return
    }
    moveMutation.mutate(
      { actorId: user.id, input: { dictTypeId, id: item.id, position } },
      {
        onSuccess: () => {
          if (useAuthStore.getState().auth.user?.id !== user.id) {
            return
          }
          const label = displayDictLabel(item.dictCode, item.value, item.label)
          toast.success(m.dicts_move_saved({ label, position }))
          onPageChange(Math.ceil(position / pagination.pageSize))
        },
      },
    )
  }

  function moveItem(move: ItemMove) {
    if (!canReorder || placeItem(orderedItems, move) === orderedItems) {
      return
    }
    const user = useAuthStore.getState().auth.user
    if (user && evaluateUserPermission(user, 'dict:write')) {
      moveMutation.mutate({ actorId: user.id, input: { ...move, dictTypeId } })
    }
  }

  function moveStatus() {
    if (moveMutation.isError) {
      return m.dicts_item_order_unconfirmed()
    }
    if (moveMutation.variables && 'position' in moveMutation.variables.input) {
      return ''
    }
    const lastMovedIndex = orderedItems.findIndex(
      (item) => item.id === moveMutation.variables?.input.id,
    )
    if (lastMovedIndex < 0) {
      return ''
    }
    const item = orderedItems[lastMovedIndex]
    const position = {
      label: displayDictLabel(item.dictCode, item.value, item.label),
      position: lastMovedIndex + 1,
    }
    return moveMutation.isPending
      ? m.dicts_item_order_saving(position)
      : m.dicts_item_order_saved(position)
  }

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            {canReorder && <TableHead aria-label={m.dicts_col_sort()} />}
            <TableHead>{m.dicts_value_label()}</TableHead>
            <TableHead className="min-w-40">{m.dicts_label_label()}</TableHead>
            <TableHead className="text-end">{m.dicts_col_sort()}</TableHead>
            <TableHead className="w-0 text-end">{m.dicts_col_actions()}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orderedItems.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4} className="text-muted-foreground h-24 text-center text-xs">
                {m.dicts_items_empty()}
              </TableCell>
            </TableRow>
          ) : (
            orderedItems.map((item, index) => (
              <DictItemRow
                key={item.id}
                item={item}
                sortable={canReorder}
                position={(pagination.page - 1) * pagination.pageSize + index + 1}
                total={pagination.total}
                onMoveTo={moveTo}
                editDisabled={editDisabled}
                onEdit={onEdit}
                onDelete={onDelete}
                onMove={moveItem}
              />
            ))
          )}
        </TableBody>
      </Table>
      {sortable && (
        <p role="status" className="sr-only">
          {moveStatus()}
        </p>
      )}
    </>
  )
}

export function DictItemsTable(props: DictItemsTableProps) {
  return (
    <Can permission="dict:write" fallback={<DictItemsTableContent {...props} sortable={false} />}>
      <DictItemsTableContent {...props} sortable />
    </Can>
  )
}
