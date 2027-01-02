import {
  useDepartmentOptions,
  installed as departmentsInstalled,
} from '@/app/modules/departments.gen'
import { canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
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
import { TagSearchInput } from '@/components/ui/multi-combobox'
import { Skeleton } from '@/components/ui/skeleton'
import type { SavedForm } from '@/config/ai-form'
import { applyServerError } from '@/lib/error-handler'
import { invalidateNoticeQueries } from '@/lib/notice-query'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayRoleName } from '@/lib/preset-labels'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { revalidateLogic, useForm, useStore } from '@tanstack/react-form'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import { CreateNoticeBaseSchema, type Notice, type NoticeDetail } from '@verluma/contract'

import { DepartmentScopePicker } from '../roles/department-scope-picker'
import { getNoticeTargetScopeOptions, getNoticeTypeOptions } from './notice-meta'

const RichTextEditor = lazy(async () => ({
  default: (await import('@/components/rich-text/rich-text-editor')).RichTextEditor,
}))

// Zod v4 不允许在含 refinement 的 Schema 上 `.pick()`，表单指纹从无 refine 的基础 Schema 派生；
// 通过 `.unwrap()` 去掉契约的默认值包装，使表单输入为必填，避免 resolver 输入/输出类型错位。
const draftFields = CreateNoticeBaseSchema.pick({
  title: true,
  content: true,
})
const noticeFormSchema = draftFields
  .extend({
    noticeType: CreateNoticeBaseSchema.shape.noticeType.unwrap(),
    targetScope: CreateNoticeBaseSchema.shape.targetScope.unwrap(),
    targetDepartmentIds: CreateNoticeBaseSchema.shape.targetDepartmentIds.unwrap(),
    targetRoleIds: CreateNoticeBaseSchema.shape.targetRoleIds.unwrap(),
    isPinned: CreateNoticeBaseSchema.shape.isPinned.unwrap(),
    publishNow: CreateNoticeBaseSchema.shape.publishNow.unwrap(),
  })
  .refine((data) => data.targetScope !== 'departments' || data.targetDepartmentIds.length > 0, {
    message: m.notices_form_validation_departments(),
    path: ['targetDepartmentIds'],
  })
  .refine((data) => data.targetScope !== 'roles' || data.targetRoleIds.length > 0, {
    message: m.notices_form_validation_roles(),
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

// 核心表单仅需公告与草稿版本，交接引用和授权信息不进入表单。
export interface NoticeDraftEdit {
  readonly notice: Notice
  readonly draft: Partial<Pick<Notice, 'title' | 'content'>>
  readonly expectedVersion: string
}

export interface NoticeDraftSubmission {
  readonly review?: { evidence: React.ReactNode; cancel: () => void }
  readonly pending: boolean
  readonly checking: boolean
  readonly checked: boolean
  readonly begin: (values: NoticeFormValues) => Promise<{ operationId: string; runId?: string }>
  readonly check: () => void
  readonly close: () => void
}

interface NoticeFormDialogProps {
  readonly submission?: NoticeDraftSubmission
  readonly open: boolean
  readonly onOpenChange: (open: boolean, saved?: SavedForm) => void
  readonly allowPublishNow: boolean
  readonly prefill?: Pick<Notice, 'title' | 'content'>
  readonly handoff?: NoticeDraftEdit
  readonly loading: boolean
  readonly failed: boolean
  readonly onRetry: () => void
  readonly notice: NoticeDetail | null
}

/**
 * 公告新建 / 草稿编辑弹窗：
 * 表单 Schema 由 `CreateNoticeBaseSchema` 派生，按受众范围条件渲染部门树多选或角色复选列表。
 */
export function NoticeFormDialog({
  open,
  onOpenChange,
  allowPublishNow,
  prefill,
  submission,
  handoff,
  notice: detail,
  loading,
  failed,
  onRetry,
}: NoticeFormDialogProps) {
  const formId = useId()
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.auth.user)
  const canReadDepartments = canUseOptionalAction(currentUser, 'department:read')
  const canReadRoles = evaluateUserPermission(currentUser, 'role:read')
  // 同一次编辑固定初始正文、受众和版本。查询刷新时不能重置用户输入或将旧草稿套用到新版本。
  const [editing, setEditing] = useState<NoticeDetail | null>(null)
  if (!open && editing) {
    setEditing(null)
  } else if (open && !failed && !loading && detail && detail.id !== editing?.id) {
    setEditing(detail)
  }
  const notice = handoff?.notice ?? editing
  const isEditing = notice !== null || loading || failed
  const [departmentSearch, setDepartmentSearch] = useState('')
  const [debouncedDepartmentSearch] = useDebouncedValue(departmentSearch.trim(), { wait: 250 })
  const [roleSearch, setRoleSearch] = useState('')
  const [roleLabels, setRoleLabels] = useState<ReadonlyMap<string, string>>(() => new Map())

  const initial = useRef('')
  const [discard, setDiscard] = useState(false)
  const savingDraft = useRef(false)
  const pending = Boolean(prefill && submission?.pending)
  const form = useForm({
    onSubmit: ({ value }) => {
      if (!savingDraft.current && !pending) {
        savingDraft.current = true
        saveMutation.mutate(value)
      }
    },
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
    setRoleLabels(new Map())
    if (notice) {
      // 保留空表单的默认值，避免 useForm 更新配置时覆盖草稿回填。
      form.reset(
        {
          title: handoff?.draft.title ?? notice.title,
          content: handoff?.draft.content ?? notice.content,
          noticeType: notice.noticeType,
          targetScope: notice.targetScope,
          targetDepartmentIds: [...notice.targetDepartmentIds],
          targetRoleIds: [...notice.targetRoleIds],
          isPinned: notice.isPinned,
          publishNow: false,
        },
        { keepDefaultValues: true },
      )
    } else if (prefill) {
      form.reset({ ...EMPTY_NOTICE_FORM, ...prefill }, { keepDefaultValues: true })
    } else {
      form.reset(EMPTY_NOTICE_FORM)
    }
    initial.current = JSON.stringify(form.state.values)
  }, [open, notice, form, prefill, handoff])

  function requestClose() {
    if (savingDraft.current) {
      return
    }
    if (!pending && initial.current !== JSON.stringify(form.state.values)) {
      setDiscard(true)
      return
    }
    onOpenChange(false)
  }

  const departmentQuery = useDepartmentOptions(
    debouncedDepartmentSearch || undefined,
    open && !handoff && targetScope === 'departments' && canReadDepartments,
  )

  const roleQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: {
        page: 1,
        pageSize: 100,
        status: 'active',
        keyword: roleSearch.trim() || undefined,
      },
    }),
    enabled: open && !handoff && targetScope === 'roles' && canReadRoles,
    placeholderData: keepPreviousData,
  })

  const saveMutation = useMutation({
    mutationFn: async (values: NoticeFormValues) => {
      if (handoff) {
        return orpcClient.notices.update({
          id: handoff.notice.id,
          expectedVersion: handoff.expectedVersion,
          title: values.title,
          content: values.content,
        })
      }
      const payload = {
        title: values.title,
        content: values.content,
        noticeType: values.noticeType,
        targetScope: values.targetScope,
        targetDepartmentIds: values.targetScope === 'departments' ? values.targetDepartmentIds : [],
        targetRoleIds: values.targetScope === 'roles' ? values.targetRoleIds : [],
        isPinned: values.isPinned,
      }
      if (editing) {
        return orpcClient.notices.update({
          ...payload,
          id: editing.id,
          expectedVersion: editing.version,
        })
      }
      const input = { ...payload, publishNow: allowPublishNow && !prefill && values.publishNow }
      const binding = prefill ? await submission?.begin(input) : undefined
      return orpcClient.notices.create({ ...input, ...binding })
    },
    onSuccess: (result, submitted) => {
      toast.success(
        notice
          ? m.notices_toast_draft_updated()
          : result.status === 'published'
            ? m.notices_toast_published()
            : m.notices_toast_draft_created(),
      )
      invalidateNoticeQueries(queryClient)
      onOpenChange(
        false,
        prefill && result.status === 'draft'
          ? { id: result.id, updatedAt: result.updatedAt, values: draftFields.parse(submitted) }
          : undefined,
      )
    },
    onError: (err) => applyServerError(err, form),
    onSettled: () => {
      savingDraft.current = false
    },
  })

  function toggleDepartment(departmentId: string, checked: boolean) {
    const current = form.getFieldValue('targetDepartmentIds')
    const next = updateSelectedIds(current, [departmentId], checked)
    form.setFieldValue('targetDepartmentIds', next)
    void form.validateField('targetDepartmentIds', 'change')
  }

  function toggleRole(roleId: string, checked: boolean) {
    const current = form.getFieldValue('targetRoleIds')
    const next = updateSelectedIds(current, [roleId], checked)
    form.setFieldValue('targetRoleIds', next)
    void form.validateField('targetRoleIds', 'change')
  }

  const header = (
    <DialogHeader>
      <DialogTitle>
        {isEditing ? m.notices_form_title_edit() : m.notices_form_title_create()}
      </DialogTitle>
      <DialogDescription>
        {handoff
          ? m.notices_handoff_edit()
          : prefill
            ? m.notices_form_ai_draft_only()
            : m.notices_form_description()}
      </DialogDescription>
    </DialogHeader>
  )
  if (!editing && (failed || loading)) {
    return (
      <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
        <DialogContent className="sm:max-w-xl">
          {header}
          {failed ? (
            <div role="alert" className="flex items-center justify-between">
              {m.detail_load_failed()}
              <Button variant="outline" onClick={onRetry}>
                {m.common_retry()}
              </Button>
            </div>
          ) : (
            <Skeleton className="h-64 w-full" />
          )}
        </DialogContent>
      </Dialog>
    )
  }

  const departmentItems = departmentQuery.data?.items ?? EMPTY_ARRAY
  const roleItems = roleQuery.data?.items ?? EMPTY_ARRAY
  const selectedRoles = selectedRoleIds.map((value) => {
    const item = roleItems.find(({ id }) => id === value)
    return { value, label: item ? displayRoleName(item) : (roleLabels.get(value) ?? value) }
  })

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          requestClose()
        }
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        {header}
        <form
          id={formId}
          inert={saveMutation.isPending || pending}
          onSubmit={(e) => {
            e.preventDefault()
            void form.handleSubmit()
          }}
          className="space-y-4"
        >
          {handoff && (
            <details className="bg-muted rounded-md p-3 text-sm wrap-anywhere">
              <summary className="cursor-pointer font-medium">
                {m.notices_handoff_original()} · <bdi>{handoff.notice.title}</bdi>
              </summary>
              <p className="text-muted-foreground mt-2 text-xs tabular-nums">{handoff.notice.id}</p>
              <p className="mt-2 whitespace-pre-wrap">{handoff.notice.content}</p>
            </details>
          )}
          <FormField
            form={form}
            name="title"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.notices_form_title_label()}</FormLabel>
                <FormControl>
                  <Input
                    placeholder={m.notices_form_title_placeholder()}
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    onBlur={field.handleBlur}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          {!handoff && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                form={form}
                name="noticeType"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{m.notices_form_type_label()}</FormLabel>
                    <FormControl>
                      <Combobox
                        value={field.state.value}
                        onValueChange={field.handleChange}
                        options={getNoticeTypeOptions()}
                        className="w-full"
                        aria-label={m.notices_form_type_label()}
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
                    <FormLabel>{m.notices_form_scope_label()}</FormLabel>
                    <FormControl>
                      <Combobox
                        value={field.state.value}
                        onValueChange={field.handleChange}
                        options={getNoticeTargetScopeOptions()
                          .filter(({ value }) => departmentsInstalled || value !== 'departments')
                          .map((option) => ({
                            value: option.value,
                            label: option.label,
                          }))}
                        className="w-full"
                        aria-label={m.notices_form_scope_label()}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          )}

          <FormField
            form={form}
            name="content"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{m.notices_form_content_label()}</FormLabel>
                <Suspense fallback={<Skeleton className="h-50 w-full" />}>
                  <FormControl>
                    <RichTextEditor
                      value={field.state.value}
                      onChange={field.handleChange}
                      onBlur={field.handleBlur}
                      aria-label={m.notices_form_content_label()}
                      placeholder={m.notices_form_content_placeholder()}
                    />
                  </FormControl>
                </Suspense>
                <FormMessage />
              </FormItem>
            )}
          />

          {!handoff && (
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
                    {m.notices_form_pinned()}
                  </Label>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {!handoff && departmentsInstalled && targetScope === 'departments' && (
            <FormField
              form={form}
              name="targetDepartmentIds"
              render={() => (
                <FormItem>
                  <FormLabel>{m.notices_form_department_label()}</FormLabel>
                  {!canReadDepartments ? (
                    <p className="text-muted-foreground text-xs">
                      {m.notices_form_department_no_permission()}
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

          {!handoff && targetScope === 'roles' && (
            <FormField
              form={form}
              name="targetRoleIds"
              render={() => (
                <FormItem className="min-w-0">
                  <FormLabel>{m.notices_form_role_label()}</FormLabel>
                  {!canReadRoles ? (
                    <p className="text-muted-foreground text-xs">
                      {m.notices_form_role_no_permission()}
                    </p>
                  ) : (
                    <div className="space-y-2">
                      <FormControl>
                        <TagSearchInput
                          label={m.notices_form_role_label()}
                          value={selectedRoles}
                          query={roleSearch}
                          onSearchChange={(query) => {
                            // 切换搜索结果前记住已选名称，旧稿中的未知角色仍可通过 ID 移除。
                            setRoleLabels(
                              new Map(selectedRoles.map(({ value, label }) => [value, label])),
                            )
                            setRoleSearch(query)
                          }}
                          placeholder={m.notices_form_role_search_placeholder()}
                          removeLabel={(item) =>
                            m.notices_remove_selected_role({ role: item.label })
                          }
                          onRemove={(item) => toggleRole(item.value, false)}
                        />
                      </FormControl>
                      <div className="text-muted-foreground flex items-center justify-between text-xs">
                        <span>
                          {m.notices_form_role_selected({ count: selectedRoleIds.length })}
                          {roleSearch ? m.notices_form_role_selection_hint() : ''}
                        </span>
                        {roleQuery.isFetching ? <span>{m.notices_form_searching()}</span> : null}
                      </div>
                      {!roleQuery.isFetching &&
                        selectedRoleIds.some((id) => !roleItems.some((role) => role.id === id)) && (
                          <p className="text-muted-foreground text-xs">
                            {m.notices_selected_role_outside_results()}
                          </p>
                        )}
                      <div className="border-border max-h-60 overflow-y-auto rounded-md border p-1.5">
                        {roleQuery.isLoading ? (
                          <p className="text-muted-foreground p-3 text-center text-xs">
                            {m.notices_form_roles_loading()}
                          </p>
                        ) : roleItems.length === 0 ? (
                          <p className="text-muted-foreground p-3 text-center text-xs">
                            {roleSearch
                              ? m.notices_form_roles_no_match()
                              : m.notices_form_roles_empty()}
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
                              <span className="font-medium">{displayRoleName(role)}</span>
                              <code className="text-muted-foreground font-mono text-[0.6875rem]">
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

          {allowPublishNow && !isEditing && !prefill && (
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
                    {m.notices_form_publish_now()}
                  </Label>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}
        </form>
        {pending && !saveMutation.isPending && (
          <p role="status" className="text-sm">
            {m.notices_receipt_pending()}
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saveMutation.isPending}
            onClick={requestClose}
          >
            {pending && !saveMutation.isPending
              ? m.notices_receipt_close()
              : m.notices_form_cancel()}
          </Button>
          <Button type="submit" form={formId} disabled={saveMutation.isPending || pending}>
            {isEditing || prefill ? m.notices_form_save_draft() : m.notices_form_create()}
          </Button>
        </DialogFooter>
        <ConfirmDialog
          open={discard}
          onOpenChange={setDiscard}
          title={m.form_discard_title()}
          desc={m.form_discard_description()}
          cancelBtnText={m.form_keep_editing()}
          confirmText={m.form_discard_changes()}
          handleConfirm={() => {
            setDiscard(false)
            onOpenChange(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
