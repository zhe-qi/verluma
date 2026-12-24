import { m } from '@/paraglide/messages.js'

const labels = new Map<string, () => string>([
  ['notice:read', m.oauth_notice_read],
  ['notice:list', m.oauth_notice_list],
  ['notice:draft', m.oauth_notice_draft],
  ['notice:propose', m.oauth_notice_propose],
  ['role:read', m.oauth_role_read],
  ['user:read', m.oauth_user_read],
  ['dict:read', m.oauth_dict_read],
  ['dict:draft', m.oauth_dict_draft],
  ['dict:propose', m.oauth_dict_propose],
  ['skills:read', m.oauth_skills_read],
])

export function scopeLabel(scope: string) {
  return labels.get(scope)?.() ?? scope
}
