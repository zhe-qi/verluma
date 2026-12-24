import { EditorDialog } from '@/components/editor-dialog'
import { PasswordInput } from '@/components/password-input'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { useDepartmentOptions } from '@/config/departments.gen'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { LocalizedPasswordSchema, LocalizedUsernameSchema } from '@/lib/form-validation'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayUserDepartment, displayDepartmentName } from '@/lib/preset-labels'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { z } from 'zod'

import {
  CreateUserInputSchema,
  EmailSchema,
  RecordStatusSchema,
  type AdminUser,
  type RecordStatus,
} from '@verluma/contract'

import { PasswordActions } from './password-field'

const NONE_DEPT_VALUE = '__none__'

const userFormSchema = CreateUserInputSchema.pick({ name: true })
  .extend({
    mode: z.enum(['create', 'edit']),
    email: z.union([z.literal(''), EmailSchema]),
    username: LocalizedUsernameSchema,
    password: z.string(),
    mustChangePassword: z.boolean(),
    departmentId: z.string(),
    status: RecordStatusSchema,
  })
  .superRefine((data, ctx) => {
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

function createUserFormDefaults(): z.input<typeof userFormSchema> {
  return {
    mode: 'create',
    name: '',
    email: '',
    username: '',
    password: '',
    mustChangePassword: true,
    departmentId: NONE_DEPT_VALUE,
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
  const [departmentSearch, setDepartmentSearch] = useState('')
  const debouncedDepartmentSearch = useDebouncedValue(departmentSearch.trim(), 250)
  const [departmentFallback, setDepartmentFallback] = useState(() =>
    editingUser ? (displayUserDepartment(editingUser) ?? '') : '',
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
          departmentId: editingUser.departmentId ?? NONE_DEPT_VALUE,
          status: editingUser.status,
        }
      : createUserFormDefaults(),
  })
  function createAnother() {
    setDepartmentSearch('')
    setDepartmentFallback('')
    form.reset(createUserFormDefaults())
  }

  const saveMutation = useMutation({
    mutationFn: (values: z.output<typeof userFormSchema>) => {
      const departmentId =
        values.departmentId && values.departmentId !== NONE_DEPT_VALUE ? values.departmentId : null
      if (editingUser) {
        return orpcClient.users.update({
          id: editingUser.id,
          name: values.name,
          email: values.email || null,
          username: values.username,
          // 编辑资料时只在明确变更归属或状态后提交，避免误触调岗检查或覆盖并发调整。
          ...(canReadDepartments && departmentId !== editingUser.departmentId
            ? { departmentId }
            : {}),
          ...(values.status !== editingUser.status ? { status: values.status } : {}),
        })
      }
      return orpcClient.users.create({
        name: values.name,
        email: values.email || null,
        username: values.username,
        password: values.password,
        mustChangePassword: values.mustChangePassword,
        departmentId,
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
              <FormLabel>{m.users_department_label()}</FormLabel>
              <FormControl>
                <Combobox
                  value={field.state.value ?? NONE_DEPT_VALUE}
                  onValueChange={(next) => {
                    field.handleChange(next)
                    setDepartmentSearch('')
                    setDepartmentFallback(
                      next === NONE_DEPT_VALUE
                        ? ''
                        : (formDepartmentOptions.find((option) => option.value === next)?.label ??
                            ''),
                    )
                  }}
                  options={[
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
