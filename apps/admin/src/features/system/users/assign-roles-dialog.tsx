import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayRoleName, displayUserName } from '@/lib/preset-labels'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'

import type { AdminUser } from '@verluma/contract'

import { RoleScopeSummary } from '../roles/role-scope'

const ROLES_PAGE_SIZE = 10

interface AssignRolesDialogProps {
  readonly user: AdminUser
  readonly onClose: () => void
}

export function AssignRolesDialog({ user, onClose }: AssignRolesDialogProps) {
  const queryClient = useQueryClient()
  const [selectedRoleIds, setSelectedRoleIds] = useState<string[]>(() => [...user.roleIds])
  const [roleKeyword, setRoleKeyword] = useState('')
  const [rolePage, setRolePage] = useState(1)
  const rolesQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: rolePage,
        pageSize: ROLES_PAGE_SIZE,
        status: 'active',
        keyword: roleKeyword.trim() || undefined,
      },
    }),
  })

  const roleOptions = rolesQuery.data?.items ?? EMPTY_ARRAY
  const rolePageMeta = rolesQuery.data?.pagination
  const roleTotalPages = rolePageMeta?.totalPages ?? 0
  const visibleRoleIds = roleOptions.map((role) => role.id)
  const visibleSelectedCount = visibleRoleIds.filter((id) => selectedRoleIds.includes(id)).length
  const allVisibleSelected =
    visibleRoleIds.length > 0 && visibleSelectedCount === visibleRoleIds.length
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected
  const hiddenSelectedCount = selectedRoleIds.length - visibleSelectedCount

  const originalRoleIds = user.roleIds
  const addRoleIds = selectedRoleIds.filter((id) => !originalRoleIds.includes(id))
  const removeRoleIds = originalRoleIds.filter((id) => !selectedRoleIds.includes(id))
  const assignRolesMutation = useMutation({
    mutationFn: () => {
      return orpcClient.users.assignRoles({
        id: user.id,
        addRoleIds,
        removeRoleIds,
      })
    },
    onSuccess: () => {
      toast.success(m.users_roles_updated())
      onClose()
      void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
    },
    onError: (err) => applyServerError(err),
  })

  function toggleRoleSelection(roleId: string, checked: boolean) {
    setSelectedRoleIds((prev) => updateSelectedIds(prev, [roleId], checked))
  }

  function changeRoleKeyword(value: string) {
    setRoleKeyword(value)
    setRolePage(1)
  }

  function toggleVisibleRoles(checked: boolean) {
    setSelectedRoleIds((prev) => updateSelectedIds(prev, visibleRoleIds, checked))
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !assignRolesMutation.isPending) {
          onClose()
        }
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{m.users_assign_title({ name: displayUserName(user) })}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3" inert={assignRolesMutation.isPending}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TableSearchInput
              value={roleKeyword}
              onChange={changeRoleKeyword}
              placeholder={m.users_assign_search()}
              className="sm:w-64"
            />
            <p className="text-muted-foreground text-xs">
              {m.users_assign_selected({ count: selectedRoleIds.length })}
              {hiddenSelectedCount > 0 ? m.users_assign_hidden({ count: hiddenSelectedCount }) : ''}
            </p>
          </div>
          <div className="border-border max-h-[22rem] overflow-y-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10 text-center">
                    <Checkbox
                      checked={allVisibleSelected}
                      indeterminate={someVisibleSelected}
                      onCheckedChange={(val) => toggleVisibleRoles(Boolean(val))}
                      aria-label={m.users_assign_select_all()}
                    />
                  </TableHead>
                  <TableHead className="min-w-40">{m.users_col_roles()}</TableHead>
                  <TableHead className="text-center">{m.users_assign_col_scope()}</TableHead>
                  <TableHead className="text-end">{m.users_assign_col_permissions()}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rolesQuery.isLoading ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                      {m.users_roles_loading()}
                    </TableCell>
                  </TableRow>
                ) : rolesQuery.isError ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                      {m.users_roles_load_failed()}
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto p-0 align-baseline"
                        onClick={() => void rolesQuery.refetch()}
                      >
                        {m.users_retry()}
                      </Button>
                    </TableCell>
                  </TableRow>
                ) : roleOptions.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="text-muted-foreground h-24 text-center">
                      {m.users_roles_empty()}
                    </TableCell>
                  </TableRow>
                ) : (
                  roleOptions.map((role) => {
                    const checked = selectedRoleIds.includes(role.id)
                    return (
                      <TableRow
                        key={role.id}
                        data-state={checked ? 'selected' : undefined}
                        className="cursor-pointer"
                        onClick={() => toggleRoleSelection(role.id, !checked)}
                      >
                        <TableCell>
                          <Checkbox
                            checked={checked}
                            onCheckedChange={(val) => toggleRoleSelection(role.id, Boolean(val))}
                            onClick={(event) => event.stopPropagation()}
                            aria-label={m.users_assign_select_role({
                              name: displayRoleName(role),
                            })}
                          />
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col">
                            <span className="font-medium">{displayRoleName(role)}</span>
                            <span className="text-muted-foreground font-mono text-xs">
                              {role.code}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <RoleScopeSummary role={role} />
                        </TableCell>
                        <TableCell className="text-end tabular-nums">
                          {m.users_permission_count({ count: role.permissions.length })}
                        </TableCell>
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </div>
          <div className="text-muted-foreground flex items-center justify-between text-xs">
            <span>{m.users_roles_total({ count: rolePageMeta?.total ?? 0 })}</span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rolePage <= 1 || rolesQuery.isLoading}
                onClick={() => setRolePage((current) => Math.max(1, current - 1))}
              >
                {m.users_prev_page()}
              </Button>
              <span className="tabular-nums">
                {rolePage} / {Math.max(roleTotalPages, 1)}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={rolePage >= roleTotalPages || rolesQuery.isLoading}
                onClick={() => setRolePage((current) => current + 1)}
              >
                {m.users_next_page()}
              </Button>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={assignRolesMutation.isPending}
            onClick={onClose}
          >
            {m.users_cancel()}
          </Button>
          <Button
            disabled={
              assignRolesMutation.isPending || (!addRoleIds.length && !removeRoleIds.length)
            }
            onClick={() => assignRolesMutation.mutate()}
          >
            {m.users_save_roles()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
