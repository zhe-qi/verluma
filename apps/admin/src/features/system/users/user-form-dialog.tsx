import { useDepartmentOptions } from '@/app/modules/departments.gen'
import { EditorDialog } from '@/components/editor-dialog'
import { PasswordInput } from '@/components/password-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { LocalizedPasswordSchema, LocalizedUsernameSchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayUserDepartment, displayDepartmentName } from '@/lib/preset-labels'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  AdminUserSchema,
  CreateUserInputSchema,
  EmailSchema,
  RecordStatusSchema,
  type AdminUser,
  type RecordStatus,
} from '@verluma/contract'

import { PasswordActions } from './password-field'

const NONE_DEPT_VALUE = '__none__'
const HIDDEN_DEPT_VALUE = '__hidden__'

const userFormSchema = CreateUserInputSchema.pick({ name: true })
  .extend({
    mode: z.enum(['create', 'edit']),
    email: z.union([z.literal(''), EmailSchema]),
    username: LocalizedUsernameSchema,
    password: z.string(),
    mustChangePassword: z.boolean(),
    departmentId: z.string(),
    secondary: AdminUserSchema.shape.memberships,
    status: RecordStatusSchema,
  })
  .superRefine((data, ctx) => {
    if (data.secondary.length && data.departmentId === NONE_DEPT_VALUE) {
      ctx.addIssue({
        code: 'custom',
        path: ['departmentId'],
        message: m.users_department_required(),
      })
    }
    if (data.mode !== 'create' && data.password.length === 0) {
      return
    }
    const parsed = LocalizedPasswordSchema.safeParse(data.password)
    if (parsed.success) {
      return
    }
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', path: ['password'], message: issue.message })
    }
  })

function createUserFormDefaults(
  primaryId: string | null | undefined,
): z.input<typeof userFormSchema> {
  return {
    mode: 'create',
    name: '',
    email: '',
    username: '',
    password: '',
    mustChangePassword: true,
    departmentId: primaryId ?? NONE_DEPT_VALUE,
    secondary: [],
    status: 'active',
  }
}

interface UserFormDialogProps {
  readonly editingUser: AdminUser | null
  readonly userId: string
  readonly canReadDepartments: boolean
  readonly statusOptions: readonly { value: RecordStatus; label: string }[]
  readonly flashRow: (id: string) => void
  readonly onClose: () => void
}

export function UserFormDialog({
  editingUser,
  userId,
  canReadDepartments,
  statusOptions,
  flashRow,
  onClose,
}: UserFormDialogProps) {
  const queryClient = useQueryClient()
  const profile = useAuthStore((state) => state.auth.user)
  const initialPrimary = canReadDepartments ? profile?.departmentId : null
  const secondary =
    editingUser?.memberships.filter(({ id }) => id !== editingUser.departmentId) ?? []
  const hiddenPrimary = !editingUser?.departmentId && secondary.length > 0
  const [departmentSearch, setDepartmentSearch] = useState('')
  const debouncedDepartmentSearch = useDebouncedValue(departmentSearch.trim(), 250)
  const [departmentFallback, setDepartmentFallback] = useState(() =>
    editingUser ? (displayUserDepartment(editingUser) ?? '') : (profile?.departmentName ?? ''),
  )
  const formDepartmentsQuery = useDepartmentOptions(
    debouncedDepartmentSearch || undefined,
    canReadDepartments,
    50,
  )
  const form = useForm({
    onSubmit: async ({ value }) => {
      // TanStack Form 提交的是校验前的原值，写入时取契约规范化后的邮箱。
      await saveMutation.mutateAsync(userFormSchema.parse(value))
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: userFormSchema },
    defaultValues: editingUser
      ? {
          mode: 'edit' as const,
          name: editingUser.name,
          email: editingUser.email ?? '',
          username: editingUser.username,
          password: '',
          mustChangePassword: editingUser.mustChangePassword,
          departmentId:
            editingUser.departmentId ?? (hiddenPrimary ? HIDDEN_DEPT_VALUE : NONE_DEPT_VALUE),
          secondary,
          status: editingUser.status,
        }
      : createUserFormDefaults(initialPrimary),
  })
  const selectedPrimary = useStore(form.store, (state) => state.values.departmentId)
  const selectedSecondary = useStore(form.store, (state) => state.values.secondary)
  function createAnother() {
    setDepartmentSearch('')
    setDepartmentFallback(profile?.departmentName ?? '')
    form.reset(createUserFormDefaults(initialPrimary))
  }

  const saveMutation = useMutation({
    mutationFn: (values: z.output<typeof userFormSchema>) => {
      const departmentId =
        values.departmentId && values.departmentId !== NONE_DEPT_VALUE ? values.departmentId : null
      if (editingUser) {
        // 只提交差量。局部任职不触发账号级治理，也不覆盖其他管理员新增的任职。
        const previous = new Set(secondary.map(({ id }) => id))
        const next = new Set(values.secondary.map(({ id }) => id))
        const addDepartmentIds = [...next.difference(previous)]
        const removeDepartmentIds = [...previous.difference(next)].filter(
          (id) => id !== departmentId,
        )
        const changes = {
          ...(values.name !== editingUser.name && { name: values.name }),
          ...((values.email || null) !== editingUser.email && { email: values.email || null }),
          ...(values.username !== editingUser.username && { username: values.username }),
          ...(canReadDepartments &&
            !hiddenPrimary &&
            departmentId !== editingUser.departmentId && { departmentId }),
          ...(canReadDepartments && addDepartmentIds.length > 0 && { addDepartmentIds }),
          ...(canReadDepartments && removeDepartmentIds.length > 0 && { removeDepartmentIds }),
          ...(values.status !== editingUser.status && { status: values.status }),
        }
        return Object.keys(changes).length
          ? orpcClient.users.update({ id: editingUser.id, ...changes })
          : Promise.resolve({ id: editingUser.id })
      }
      return orpcClient.users.create({
        name: values.name,
        email: values.email || null,
        username: values.username,
        password: values.password,
        mustChangePassword: values.mustChangePassword,
        ...(canReadDepartments && {
          departmentId,
          departmentIds: values.secondary.map(({ id }) => id),
        }),
        status: values.status,
        roleIds: [],
      })
    },
    onSuccess: (_data, values) => {
      toast.success(editingUser ? m.users_updated() : m.users_created())
      if (editingUser) {
        flashRow(editingUser.id)
      }
      void queryClient.invalidateQueries({ queryKey: orpc.users.list.key() })
      if (editingUser) {
        void queryClient.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
        void queryClient.invalidateQueries({ queryKey: orpc.users.getById.key() })
      }
      if (editingUser && values.status === 'disabled') {
        void queryClient.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      }
    },
  })

  const formDepartmentOptions = (formDepartmentsQuery.data?.items ?? EMPTY_ARRAY).map((dept) => ({
    value: dept.id,
    label: m.users_department_option({ name: displayDepartmentName(dept), code: dept.code }),
  }))
  return (
    <EditorDialog
      open
      form={form}
      title={editingUser ? m.users_edit_title() : m.users_create_title()}
      saveLabel={m.users_save()}
      className="sm:max-w-md"
      onClose={onClose}
      onCreateAnother={editingUser ? undefined : createAnother}
    >
      <FormField
        form={form}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{m.users_field_name()}</FormLabel>
            <FormControl>
              <Input
                placeholder={m.users_name_placeholder()}
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        form={form}
        name="username"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{m.users_field_username()}</FormLabel>
            <FormControl>
              <Input
                placeholder={m.users_username_placeholder()}
                autoComplete="off"
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      <FormField
        form={form}
        name="email"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{m.users_field_email()}</FormLabel>
            <FormControl>
              <Input
                placeholder="user@verluma.dev"
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
      {!editingUser ? (
        <>
          <FormField
            form={form}
            name="password"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.users_field_initial_password()}</FormLabel>
                <FormControl>
                  <PasswordInput
                    placeholder={m.users_password_placeholder()}
                    autoComplete="new-password"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <PasswordActions
                  value={field.state.value}
                  onGenerate={field.handleChange}
                  disabled={saveMutation.isPending}
                />
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            form={form}
            name="mustChangePassword"
            render={({ field }) => (
              <FormItem>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={field.state.value}
                    onCheckedChange={(value) => field.handleChange(Boolean(value))}
                  />
                  {m.users_force_change_password()}
                </label>
                <FormMessage />
              </FormItem>
            )}
          />
        </>
      ) : null}
      {canReadDepartments && (
        <FormField
          form={form}
          name="departmentId"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.users_primary_department()}</FormLabel>
              <FormControl>
                <Combobox
                  value={field.state.value ?? NONE_DEPT_VALUE}
                  disabled={hiddenPrimary}
                  onValueChange={(next) => {
                    field.handleChange(next)
                    form.setFieldValue(
                      'secondary',
                      selectedSecondary.filter(({ id }) => id !== next),
                    )
                    setDepartmentSearch('')
                    setDepartmentFallback(
                      next === NONE_DEPT_VALUE
                        ? ''
                        : (formDepartmentOptions.find((option) => option.value === next)?.label ??
                            ''),
                    )
                  }}
                  options={[
                    ...(hiddenPrimary
                      ? [{ value: HIDDEN_DEPT_VALUE, label: m.users_hidden_primary() }]
                      : []),
                    { value: NONE_DEPT_VALUE, label: m.users_no_department() },
                    ...formDepartmentOptions,
                  ]}
                  searchable
                  onSearchChange={setDepartmentSearch}
                  loading={formDepartmentsQuery.isFetching}
                  fallbackLabel={
                    field.state.value !== NONE_DEPT_VALUE
                      ? departmentFallback || undefined
                      : undefined
                  }
                  placeholder={m.users_search_own_department()}
                  emptyMessage={m.users_no_matching_department()}
                  className="w-full"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
      {canReadDepartments && (
        <FormField
          form={form}
          name="secondary"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{m.users_secondary_departments()}</FormLabel>
              <FormControl>
                <Combobox
                  value=""
                  searchable
                  onSearchChange={setDepartmentSearch}
                  loading={formDepartmentsQuery.isFetching}
                  placeholder={m.users_add_secondary()}
                  emptyMessage={m.users_no_matching_department()}
                  options={formDepartmentOptions.filter(
                    ({ value }) =>
                      value !== selectedPrimary &&
                      !selectedSecondary.some(({ id }) => id === value),
                  )}
                  onValueChange={(value) => {
                    const item = formDepartmentsQuery.data?.items.find(({ id }) => id === value)
                    if (item) {
                      field.handleChange([
                        ...selectedSecondary,
                        { id: item.id, name: item.name, code: item.code },
                      ])
                    }
                    setDepartmentSearch('')
                  }}
                />
              </FormControl>
              <div className="flex flex-wrap gap-1">
                {selectedSecondary.map((dept) => (
                  <Button
                    key={dept.id}
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={m.users_remove_secondary({ name: displayDepartmentName(dept) })}
                    onClick={() =>
                      field.handleChange(selectedSecondary.filter(({ id }) => id !== dept.id))
                    }
                  >
                    {displayDepartmentName(dept)}
                    <X className="size-3" />
                  </Button>
                ))}
              </div>
              {editingUser && (
                <p className="text-muted-foreground text-xs">{m.users_secondary_hint()}</p>
              )}
              <FormMessage />
            </FormItem>
          )}
        />
      )}
      <FormField
        form={form}
        name="status"
        render={({ field }) => (
          <FormItem>
            <FormLabel>{m.users_field_status()}</FormLabel>
            <FormControl>
              <Combobox
                value={field.state.value}
                onValueChange={field.handleChange}
                options={statusOptions}
                disabled={editingUser?.id === userId}
                className="w-full"
              />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />
    </EditorDialog>
  )
}
