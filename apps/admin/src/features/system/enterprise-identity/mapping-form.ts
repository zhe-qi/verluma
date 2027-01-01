import { m } from '@/paraglide/messages.js'
import { revalidateLogic, useForm } from '@tanstack/react-form'

import { EnterpriseMappingSchema, type EnterpriseMapping } from '@verluma/contract'

export function readMapping(draft: EnterpriseMapping | string) {
  let value: unknown = draft
  if (typeof draft === 'string') {
    try {
      value = JSON.parse(draft)
    } catch {
      return { error: m.enterprise_identity_invalid_json() }
    }
  }
  const parsed = EnterpriseMappingSchema.safeParse(value)
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => {
      const field = issue.path.join('.')
      return field
        ? m.enterprise_identity_invalid_mapping({ field })
        : m.enterprise_identity_invalid_rule()
    })
    return { error: [...new Set(errors)].join(' ') }
  }
  return { mapping: parsed.data }
}

export function useMappingForm(
  initial: EnterpriseMapping,
  preview: (mapping: EnterpriseMapping) => void,
  invalid: () => void,
  edited: (mapping: EnterpriseMapping) => void,
) {
  return useForm({
    defaultValues: { mapping: initial, json: null as string | null },
    listeners: {
      onChange: ({ formApi, fieldApi }) => {
        if (fieldApi.name.startsWith('mapping.')) {
          edited(formApi.state.values.mapping)
        }
      },
    },
    validationLogic: revalidateLogic(),
    validators: { onDynamic: ({ value }) => readMapping(value.json ?? value.mapping).error },
    onSubmitInvalid: invalid,
    onSubmit: ({ value }) => {
      const { mapping } = readMapping(value.json ?? value.mapping)
      if (mapping) {
        preview(mapping)
      }
    },
  })
}

export type MappingForm = ReturnType<typeof useMappingForm>

interface MappingIssue {
  target: string
  department?: string
  message: string
}

// 组织树只挂载当前部门。按整份草稿定位错误，切换部门后仍能回到未完成的规则。
export function mappingIssues(
  mapping: EnterpriseMapping,
  name: (id: string) => string,
  hasDepartments: boolean,
) {
  const issues: MappingIssue[] = []
  if (!EnterpriseMappingSchema.shape.roots.safeParse(mapping.roots).success) {
    issues.push({ target: 'roots', message: m.enterprise_identity_root_error() })
  }
  if (!mapping.departments.length && !issues.length) {
    issues.push(
      hasDepartments
        ? { target: 'department', message: m.enterprise_identity_choose_department() }
        : { target: 'roots', message: m.enterprise_identity_need_mapping() },
    )
  }
  const owners = new Map<string, string>()
  for (const { externalId, departmentId } of mapping.departments) {
    const owner = owners.get(departmentId)
    if (!departmentId || owner) {
      issues.push({
        target: 'department',
        department: externalId,
        message: owner
          ? m.enterprise_identity_duplicate_department({ name: name(owner) })
          : m.enterprise_identity_choose_department(),
      })
    } else {
      owners.set(departmentId, externalId)
    }
  }
  for (const [index, rule] of mapping.rules.entries()) {
    const department = rule.externalId
    if (
      rule.kind === 'role' &&
      !EnterpriseMappingSchema.shape.rules.element.shape.externalRoleId
        .unwrap()
        .safeParse(rule.externalRoleId).success
    ) {
      issues.push({
        target: 'external-' + index,
        department,
        message: m.enterprise_identity_need_external(),
      })
    }
    if (!rule.roleId) {
      issues.push({
        target: 'role-' + index,
        department,
        message: m.enterprise_identity_choose_role(),
      })
    }
  }
  return issues
}
