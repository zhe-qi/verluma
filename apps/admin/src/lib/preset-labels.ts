import { m } from '@/paraglide/messages.js'

type Label = (inputs?: Record<string, never>, options?: { locale: 'zh-CN' }) => string

// 只有键和简体中文原文都匹配时才翻译，管理员改名后立即展示新名称。
function displayPreset(raw: string, label: Label | undefined): string {
  return label && raw === label({}, { locale: 'zh-CN' }) ? label() : raw
}

const userNames = new Map<string, Label>([
  ['admin', m.preset_user_admin],
  ['member', m.preset_user_member],
  ['ops_specialist', m.preset_user_ops_specialist],
  ['rd_frontend', m.preset_user_rd_frontend],
  ['rd_backend', m.preset_user_rd_backend],
  ['sec_auditor', m.preset_user_sec_auditor],
  ['ops_lead', m.preset_user_ops_lead],
  ['rd_lead', m.preset_user_rd_lead],
  ['former_ops', m.preset_user_former_ops],
])

export function displayUserName(user: { username: string | null; name: string }) {
  return displayPreset(user.name, user.username ? userNames.get(user.username) : undefined)
}

const roleNames = new Map<string, Label>([
  ['super_admin', m.preset_role_admin],
  ['dept_manager', m.preset_role_manager],
  ['member', m.preset_role_member],
])

export function displayRoleName(role: { code: string; name: string; isSystem: boolean }) {
  return role.isSystem ? displayPreset(role.name, roleNames.get(role.code)) : role.name
}

const departmentNames = new Map<string, Label>([
  ['HQ', m.preset_dept_hq],
  ['RD', m.preset_dept_rd],
  ['RD_BACKEND', m.preset_dept_rd_backend],
  ['RD_FRONTEND', m.preset_dept_rd_frontend],
  ['RD_QA', m.preset_dept_rd_qa],
  ['OPS', m.preset_dept_ops],
  ['OPS_MARKETING', m.preset_dept_ops_marketing],
  ['OPS_SERVICE', m.preset_dept_ops_service],
  ['FIN', m.preset_dept_fin],
  ['HR', m.preset_dept_hr],
  ['LEGAL', m.preset_dept_legal],
])

export function displayDepartmentName(department: { code: string; name: string }) {
  return displayPreset(department.name, departmentNames.get(department.code))
}

export function displayUserDepartment(user: {
  departmentCode: string | null
  departmentName: string | null
}) {
  if (!user.departmentName || !user.departmentCode) {
    return user.departmentName
  }
  return displayDepartmentName({ code: user.departmentCode, name: user.departmentName })
}

const dictNames = new Map<string, Label>([
  ['record_status', m.preset_dict_status],
  ['data_scope', m.preset_dict_scope],
])

export function displayDictName(dict: { code: string; name: string }) {
  return displayPreset(dict.name, dictNames.get(dict.code))
}

const dictLabels = new Map<string, ReadonlyMap<string, Label>>([
  [
    'record_status',
    new Map([
      ['active', m.status_active],
      ['disabled', m.preset_dict_disabled],
    ]),
  ],
  [
    'data_scope',
    new Map([
      ['ALL', m.scope_all],
      ['DEPT_AND_CHILDREN', m.scope_department_tree],
      ['DEPT_ONLY', m.scope_department],
      ['CUSTOM', m.scope_custom],
      ['SELF_ONLY', m.scope_self],
    ]),
  ],
])

export function displayDictLabel(code: string, value: string, label: string) {
  return displayPreset(label, dictLabels.get(code)?.get(value))
}

const paramNames = new Map<string, Label>([
  ['sys.site_name', m.preset_param_site],
  ['sys.upload_max_mb', m.preset_param_upload],
  ['sys.audit_log_retention_days', m.preset_param_audit],
  ['sys.login_log_retention_days', m.preset_param_login_logs],
  ['sys.login_max_failures', m.preset_param_failures],
  ['sys.login_lock_minutes', m.preset_param_lock],
])

export function displayParamName(param: { key: string; name: string }) {
  return displayPreset(param.name, paramNames.get(param.key))
}

export function displaySiteName(name: string) {
  return displayPreset(name, m.preset_site_title)
}
