import { evaluateUserPermission } from '@/components/can'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import { CreateNoticeBaseSchema, type Notice } from '@verluma/contract'

import { DepartmentScopePicker } from '../roles/department-scope-picker'
import { NOTICE_TARGET_SCOPE_OPTIONS, NOTICE_TYPE_OPTIONS } from './notice-meta'

// Zod v4 不允许在含 refinement 的 Schema 上 `.pick()`，表单指纹从无 refine 的基础 Schema 派生；
// 通过 `.unwrap()` 去掉契约的默认值包装，使表单输入为必填，避免 resolver 输入/输出类型错位。
const noticeFormSchema = CreateNoticeBaseSchema.pick({
  title: true,
  content: true,
})
  .extend({
    noticeType: CreateNoticeBaseSchema.shape.noticeType.unwrap(),
    targetScope: CreateNoticeBaseSchema.shape.targetScope.unwrap(),
    targetDepartmentIds: CreateNoticeBaseSchema.shape.targetDepartmentIds.unwrap(),
    targetRoleIds: CreateNoticeBaseSchema.shape.targetRoleIds.unwrap(),
    isPinned: CreateNoticeBaseSchema.shape.isPinned.unwrap(),
    publishNow: CreateNoticeBaseSchema.shape.publishNow.unwrap(),
  })
  .refine((data) => data.targetScope !== 'departments' || data.targetDepartmentIds.length > 0, {
    message: '按部门定向发布时至少需要选择一个目标部门',
    path: ['targetDepartmentIds'],
  })
  .refine((data) => data.targetScope !== 'roles' || data.targetRoleIds.length > 0, {
    message: '按角色定向发布时至少需要选择一个目标角色',
    path: ['targetRoleIds'],
  })

type NoticeFormValues = z.infer<typeof noticeFormSchema>

const EMPTY_NOTICE_FORM: NoticeFormValues = {
  title: '',
  content: '',
  noticeType: 'announcement',
  targetScope: 'all',
  targetDepartmentIds: [],
  targetRoleIds: [],
  isPinned: false,
  publishNow: false,
}

interface NoticeFormDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** 传入草稿公告表示编辑模式；`null` 表示新建。 */
  readonly notice: Notice | null
}

/**
 * 公告新建 / 草稿编辑弹窗：
 * 表单 Schema 由 `CreateNoticeBaseSchema` 派生，按受众范围条件渲染部门树多选或角色复选列表。
 */
export function NoticeFormDialog({ open, onOpenChange, notice }: NoticeFormDialogProps) {
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadDepartments = evaluateUserPermission(currentUser, 'department:read')
  const canReadRoles = evaluateUserPermission(currentUser, 'role:read')
  const isEditing = notice !== null
  const [departmentSearch, setDepartmentSearch] = useState('')
  const debouncedDepartmentSearch = useDebouncedValue(departmentSearch.trim(), 250)
  const [roleSearch, setRoleSearch] = useState('')
  const debouncedRoleSearch = useDebouncedValue(roleSearch.trim(), 250)

  const form = useForm({
    onSubmit: ({ value }) => saveMutation.mutate(value),
    validationLogic: revalidateLogic(),
    validators: { onDynamic: noticeFormSchema },
    defaultValues: EMPTY_NOTICE_FORM,
  })

  const targetScope = useStore(form.store, (state) => state.values.targetScope)
  const selectedDepartmentIds = useStore(form.store, (state) => state.values.targetDepartmentIds)
  const selectedRoleIds = useStore(form.store, (state) => state.values.targetRoleIds)

  useEffect(() => {
    if (!open) {
      return
    }
    setDepartmentSearch('')
    setRoleSearch('')
    if (notice) {
      form.reset({
        title: notice.title,
        content: notice.content,
        noticeType: notice.noticeType,
        targetScope: notice.targetScope,
        targetDepartmentIds: [...notice.targetDepartmentIds],
        targetRoleIds: [...notice.targetRoleIds],
        isPinned: notice.isPinned,
        publishNow: false,
      })
    } else {
      form.reset(EMPTY_NOTICE_FORM)
    }
  }, [open, notice, form])

  const departmentQuery = useQuery({
    ...orpc.departments.list.queryOptions({
      input: {
        status: 'active',
        keyword: debouncedDepartmentSearch || undefined,
      },
    }),
    enabled: open && targetScope === 'departments' && canReadDepartments,
    placeholderData: keepPreviousData,
  })

  const roleQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: 1,
        pageSize: 100,
        status: 'active',
        keyword: debouncedRoleSearch || undefined,
      },
    }),
    enabled: open && targetScope === 'roles' && canReadRoles,
    placeholderData: keepPreviousData,
  })

  const saveMutation = useMutation({
    mutationFn: (values: NoticeFormValues) => {
      const targetDepartmentIds =
        values.targetScope === 'departments' ? values.targetDepartmentIds : []
      const targetRoleIds = values.targetScope === 'roles' ? values.targetRoleIds : []
      if (notice) {
        return orpcClient.notices.update({
          id: notice.id,
          title: values.title,
          content: values.content,
          noticeType: values.noticeType,
          targetScope: values.targetScope,
          targetDepartmentIds,
          targetRoleIds,
          isPinned: values.isPinned,
        })
      }
      return orpcClient.notices.create({
        title: values.title,
        content: values.content,
        noticeType: values.noticeType,
        targetScope: values.targetScope,
        targetDepartmentIds,
        targetRoleIds,
        isPinned: values.isPinned,
        publishNow: values.publishNow,
      })
    },
    onSuccess: (result) => {
      toast.success(
        notice ? '公告草稿已更新' : result.status === 'published' ? '公告已发布' : '公告草稿已创建',
      )
      void queryClient.invalidateQueries({ queryKey: orpc.notices.list.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.unreadSummary.key() })
      void queryClient.invalidateQueries({ queryKey: orpc.notifications.listNotices.key() })
      onOpenChange(false)
    },
    onError: (err) => applyServerError(err, form),
  })

  function toggleDepartment(departmentId: string, checked: boolean) {
    const current = form.getFieldValue('targetDepartmentIds')
    const next = checked
      ? [...new Set([...current, departmentId])]
      : current.filter((id) => id !== departmentId)
    form.setFieldValue('targetDepartmentIds', next)
    void form.validateField('targetDepartmentIds', 'change')
  }

  function toggleRole(roleId: string, checked: boolean) {
    const current = form.getFieldValue('targetRoleIds')
    const next = checked
      ? [...new Set([...current, roleId])]
      : current.filter((id) => id !== roleId)
    form.setFieldValue('targetRoleIds', next)
    void form.validateField('targetRoleIds', 'change')
  }

  const departmentItems = departmentQuery.data?.items ?? EMPTY_ARRAY
  const roleItems = roleQuery.data?.items ?? EMPTY_ARRAY

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEditing ? '编辑公告草稿' : '新建公告'}</DialogTitle>
          <DialogDescription>
            草稿保存后可在列表中选择发布；勾选「创建后立即发布」将直接对目标受众可见。
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void form.handleSubmit()
          }}
          className="space-y-4"
        >
          <FormField
            form={form}
            name="title"
            render={({ field }) => (
              <FormItem>
                <FormLabel>公告标题</FormLabel>
                <FormControl>
                  <Input
                    placeholder="例如 系统维护通知"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <FormField
              form={form}
              name="noticeType"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>公告类型</FormLabel>
                  <FormControl>
                    <Combobox
                      value={field.state.value}
                      onValueChange={field.handleChange}
                      options={NOTICE_TYPE_OPTIONS.map((option) => ({
                        value: option.value,
                        label: option.label,
                      }))}
                      className="w-full"
                      aria-label="公告类型"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              form={form}
              name="targetScope"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>可见范围</FormLabel>
                  <FormControl>
                    <Combobox
                      value={field.state.value}
                      onValueChange={field.handleChange}
                      options={NOTICE_TARGET_SCOPE_OPTIONS.map((option) => ({
                        value: option.value,
                        label: option.label,
                      }))}
                      className="w-full"
                      aria-label="可见范围"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          </div>

          <FormField
            form={form}
            name="content"
            render={({ field }) => (
              <FormItem>
                <FormLabel>公告正文</FormLabel>
                <FormControl>
                  <textarea
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                    rows={8}
                    placeholder="输入公告正文，换行将在展示时保留..."
                    className="border-input placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/30 min-h-40 w-full rounded-lg border bg-transparent px-2.5 py-2 text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-inset aria-invalid:ring-3 aria-invalid:ring-inset"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            form={form}
            name="isPinned"
            render={({ field }) => (
              <FormItem>
                <Label className="cursor-pointer font-normal">
                  <Checkbox
                    checked={field.state.value}
                    onCheckedChange={(value) => field.handleChange(Boolean(value))}
                  />
                  置顶展示
                </Label>
                <FormMessage />
              </FormItem>
            )}
          />

          {targetScope === 'departments' && (
            <FormField
              form={form}
              name="targetDepartmentIds"
              render={() => (
                <FormItem>
                  <FormLabel>目标部门</FormLabel>
                  {!canReadDepartments ? (
                    <p className="text-muted-foreground text-xs">
                      当前账号缺少「查询组织部门树」权限，无法选择指定部门。
                    </p>
                  ) : (
                    <DepartmentScopePicker
                      departments={departmentItems}
                      selectedIds={selectedDepartmentIds}
                      onToggle={toggleDepartment}
                      searchValue={departmentSearch}
                      onSearchChange={setDepartmentSearch}
                      loading={departmentQuery.isLoading || departmentQuery.isFetching}
                    />
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {targetScope === 'roles' && (
            <FormField
              form={form}
              name="targetRoleIds"
              render={() => (
                <FormItem>
                  <FormLabel>目标角色</FormLabel>
                  {!canReadRoles ? (
                    <p className="text-muted-foreground text-xs">
                      当前账号缺少「查询角色」权限，无法选择指定角色。
                    </p>
                  ) : (
                    <div className="space-y-2">
                      <TableSearchInput
                        value={roleSearch}
                        onChange={setRoleSearch}
                        placeholder="搜索角色名称或编码..."
                        className="sm:w-full"
                      />
                      <div className="text-muted-foreground flex items-center justify-between text-xs">
                        <span>
                          已选 {selectedRoleIds.length} 个角色
                          {roleSearch ? '（搜索结果外的已选项仍会保留）' : ''}
                        </span>
                        {roleQuery.isFetching ? <span>搜索中…</span> : null}
                      </div>
                      <div className="border-border max-h-60 overflow-y-auto rounded-md border p-1.5">
                        {roleQuery.isLoading ? (
                          <p className="text-muted-foreground p-3 text-center text-xs">
                            正在加载角色...
                          </p>
                        ) : roleItems.length === 0 ? (
                          <p className="text-muted-foreground p-3 text-center text-xs">
                            {roleSearch ? '未找到匹配角色' : '暂无可选角色'}
                          </p>
                        ) : (
                          roleItems.map((role) => (
                            <label
                              key={role.id}
                              className="hover:bg-muted/50 flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs"
                            >
                              <Checkbox
                                checked={selectedRoleIds.includes(role.id)}
                                onCheckedChange={(value) => toggleRole(role.id, Boolean(value))}
                              />
                              <span className="font-medium">{role.name}</span>
                              <code className="text-muted-foreground font-mono text-[11px]">
                                {role.code}
                              </code>
                            </label>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {!isEditing && (
            <FormField
              form={form}
              name="publishNow"
              render={({ field }) => (
                <FormItem>
                  <Label className="cursor-pointer font-normal">
                    <Checkbox
                      checked={field.state.value}
                      onCheckedChange={(value) => field.handleChange(Boolean(value))}
                    />
                    创建后立即发布
                  </Label>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" disabled={saveMutation.isPending}>
              {isEditing ? '保存草稿' : '创建公告'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
