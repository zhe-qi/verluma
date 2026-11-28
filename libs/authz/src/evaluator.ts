import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import * as cedar from '@cedar-policy/cedar-wasm/nodejs'

import { type DataScopeType } from '@verluma/contract/enums'

import {
  CEDAR_NAMESPACE,
  buildCedarSchemaJson,
  type CedarSchemaJson,
  type Permission,
} from './actions.ts'

/** 进 WASM 的按需用户切片（禁止全库序列化进 WASM） */
export interface AuthzPrincipalSlice {
  readonly id: string
  readonly isSuperAdmin: boolean
  readonly isDisabled?: boolean
  readonly departmentId?: string | null
  readonly dataScope: DataScopeType
  /** 由部门树预先展开的可见部门 ID 列表（仅 DEPT_ONLY / DEPT_AND_CHILDREN 使用） */
  readonly visibleDepartmentIds?: readonly string[]
  /**
   * 角色切片：实体 uid 必须用不可变主键 `id`（UUIDv7），
   * `code` 仅作为可读属性，严禁进策略作用域（Cedar 安全要求：禁止可变标识符）。
   */
  readonly roles: ReadonlyArray<{
    readonly id: string
    readonly code: string
    readonly permissions: readonly Permission[]
  }>
}

/** 进 WASM 的目标资源切片 */
export interface AuthzResourceSlice {
  readonly id: string
  readonly resourceType: string
  readonly ownerId?: string | null
  readonly departmentId?: string | null
}

/**
 * 动作级（功能权限点）校验使用的合成资源实体。
 * 策略侧以 `resource == Verluma::Resource::"global"` 作为作用域锚点，
 * 使“只校验功能权限点”成为显式语义；具体资源实例不由 RBAC 策略放行，
 * 行级可见性由 `assertDataScopeAccess()` 单点承担。
 */
export const GLOBAL_RESOURCE = {
  id: 'global',
  resourceType: 'system',
} as const satisfies AuthzResourceSlice

/** 存 PG / 缓存的 ReBAC Policy Template 实例化链接 */
export interface AuthzTemplateLink {
  readonly id: string
  readonly templateId: string
  readonly principalId: string
  readonly resourceId: string
}

export interface AuthzEvaluationInput {
  readonly principal: AuthzPrincipalSlice
  readonly action: Permission
  readonly resource: AuthzResourceSlice
  readonly templateLinks?: readonly AuthzTemplateLink[]
}

export interface AuthzDecision {
  readonly decision: 'allow' | 'deny'
  readonly allowed: boolean
  /** 命中并决定结果的 Cedar 策略 ID 列表（可写入 WideEvent `cedarPolicy`） */
  readonly reason: readonly string[]
  readonly errors: readonly string[]
}

export interface CedarValidationResult {
  readonly valid: boolean
  readonly errors: readonly string[]
}

export interface AuthzBundle {
  readonly schema: cedar.SchemaJson<string>
  readonly staticPolicies: Readonly<Record<string, string>>
  readonly templates: Readonly<Record<string, string>>
}

const PACKAGE_ROOT = resolve(dirname(import.meta.filename), '..')
export const CEDAR_SCHEMA_PATH = resolve(PACKAGE_ROOT, 'cedar.schema.json')
export const BASELINE_POLICY_PATH = resolve(PACKAGE_ROOT, 'policies', 'baseline.cedar')
export const TEMPLATES_POLICY_PATH = resolve(PACKAGE_ROOT, 'policies', 'templates.cedar')

function extractPolicyId(policyText: string, fallback: string): string {
  const match = /@id\("([^"]+)"\)/.exec(policyText)
  return match?.[1] ?? fallback
}

function parseStaticPolicyMap(staticText: string): Readonly<Record<string, string>> {
  const parts = cedar.policySetTextToParts(staticText)
  if (parts.type === 'failure') {
    const messages = parts.errors.map((err) => err.message).join('; ')
    throw new Error(`解析静态 Cedar 底线策略失败：${messages}`)
  }
  if (parts.policy_templates.length > 0) {
    throw new Error('静态 Cedar 底线策略文件中包含模板')
  }
  const policies: Record<string, string> = {}
  parts.policies.forEach((policy, idx) => {
    const id = extractPolicyId(policy, `policy_${idx}`)
    if (Object.hasOwn(policies, id)) {
      throw new Error(`静态 Cedar 底线策略存在重复 @id："${id}"`)
    }
    policies[id] = policy
  })
  return policies
}

function parseTemplateMap(templatesText: string): Readonly<Record<string, string>> {
  const parts = cedar.policySetTextToParts(templatesText)
  if (parts.type === 'failure') {
    const messages = parts.errors.map((err) => err.message).join('; ')
    throw new Error(`解析 Cedar Policy Templates 失败：${messages}`)
  }
  if (parts.policies.length > 0) {
    throw new Error('Cedar 模板文件中包含静态策略')
  }
  const templates: Record<string, string> = {}
  parts.policy_templates.forEach((tpl, idx) => {
    const id = extractPolicyId(tpl, `template_${idx}`)
    if (Object.hasOwn(templates, id)) {
      throw new Error(`Cedar Policy Templates 存在重复 @id："${id}"`)
    }
    templates[id] = tpl
  })
  return templates
}

async function resolveExistingPolicyPath(filename: string): Promise<string> {
  const candidates = [
    resolve(dirname(import.meta.filename), 'policies', filename),
    resolve(PACKAGE_ROOT, 'policies', filename),
  ]
  for (const candidate of candidates) {
    try {
      // 兼容源码开发态（../policies）与 tsdown 打包态（dist/policies）
      // oxlint-disable-next-line no-await-in-loop
      await access(candidate)
      return candidate
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return resolve(PACKAGE_ROOT, 'policies', filename)
}

/** 异步加载静态 `.cedar` 底线策略与 Policy Templates（零 `*Sync` 阻塞 IO，保留 `@id` 作为可读策略 ID） */
export async function loadDefaultAuthzBundle(): Promise<AuthzBundle> {
  const [baselinePath, templatesPath] = await Promise.all([
    resolveExistingPolicyPath('baseline.cedar'),
    resolveExistingPolicyPath('templates.cedar'),
  ])
  const [staticText, templatesText] = await Promise.all([
    readFile(baselinePath, 'utf8'),
    readFile(templatesPath, 'utf8'),
  ])
  return parseAuthzBundle(staticText, templatesText)
}

export function parseAuthzBundle(staticText: string, templatesText: string): AuthzBundle {
  return {
    schema: buildCedarSchemaJson(),
    staticPolicies: parseStaticPolicyMap(staticText),
    templates: parseTemplateMap(templatesText),
  }
}

function toCedarTemplateLinks(links: readonly AuthzTemplateLink[]): cedar.TemplateLink[] {
  return links
    .filter((link) => link.resourceId !== GLOBAL_RESOURCE.id)
    .map((link) => ({
      templateId: link.templateId,
      newId: link.id,
      values: {
        '?principal': { type: `${CEDAR_NAMESPACE}::User`, id: link.principalId },
        '?resource': { type: `${CEDAR_NAMESPACE}::Resource`, id: link.resourceId },
      },
    }))
}

/**
 * Cedar WASM 线程局部预解析缓存（`preparseSchema` / `preparsePolicySet`）无删除接口，
 * 固定槽位数量并按内容指纹 LRU 复用，既支持多求值器/热重载隔离又杜绝 WASM 内存泄漏。
 */
const MAX_PREPARSED_CACHE_SLOTS = 8

function fingerprintJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function createPreparsedSlotCache<T>(
  slotPrefix: string,
  preparse: (slotId: string, payload: T) => cedar.CheckParseAnswer,
) {
  const slotByHash = new Map<string, string>()
  let nextSlotIndex = 0

  return {
    acquire(hash: string, payload: T): string | null {
      const existing = slotByHash.get(hash)
      if (existing !== undefined) {
        // 刷新 LRU 顺序，确保热策略/Schema 永不被冷测试实例挤出
        slotByHash.delete(hash)
        slotByHash.set(hash, existing)
        return existing
      }

      let targetSlot: string
      let evictedHash: string | undefined
      if (nextSlotIndex < MAX_PREPARSED_CACHE_SLOTS) {
        targetSlot = `${slotPrefix}:${nextSlotIndex}`
      } else {
        const oldest = slotByHash.entries().next().value
        if (!oldest) {
          return null
        }
        ;[evictedHash, targetSlot] = oldest
      }

      const parsed = preparse(targetSlot, payload)
      if (parsed.type === 'failure') {
        return null
      }

      if (evictedHash !== undefined) {
        slotByHash.delete(evictedHash)
      } else {
        nextSlotIndex += 1
      }
      slotByHash.set(hash, targetSlot)
      return targetSlot
    },
  }
}

const preparsedSchemaCache = createPreparsedSlotCache<cedar.SchemaJson<string>>(
  'verluma:schema',
  (slotId, schema) => cedar.preparseSchema(slotId, schema),
)

const preparsedPolicySetCache = createPreparsedSlotCache<cedar.PolicySet>(
  'verluma:pset',
  (slotId, policies) => cedar.preparsePolicySet(slotId, policies),
)

function buildSliceEntities(
  principal: AuthzPrincipalSlice,
  resource: AuthzResourceSlice,
): cedar.Entities {
  // 按不可变主键 role.id 去重并合并有效权限集合：
  // `User.parents` 已完整保留 `principal in Verluma::Role::"<id>"` 层级语义，
  // 不再重复序列化每个 Role 实体的 permissions 数组跨 JS↔WASM 边界，避免多角色多权限点下的线性反序列化放大。
  const uniqueRoleIds = new Set<string>()
  const effectivePermissions = new Set<string>()
  for (const role of principal.roles) {
    uniqueRoleIds.add(role.id)
    for (const perm of role.permissions) {
      effectivePermissions.add(perm)
    }
  }

  const userEntity: cedar.EntityJson = {
    uid: { type: `${CEDAR_NAMESPACE}::User`, id: principal.id },
    attrs: {
      isSuperAdmin: principal.isSuperAdmin,
      isDisabled: principal.isDisabled ?? false,
      departmentId: principal.departmentId ?? '',
      dataScope: principal.dataScope,
      visibleDepartmentIds: [...(principal.visibleDepartmentIds ?? [])],
      permissions: [...effectivePermissions],
    },
    parents: [...uniqueRoleIds].map((roleId) => ({
      type: `${CEDAR_NAMESPACE}::Role`,
      id: roleId,
    })),
  }

  const resourceEntity: cedar.EntityJson = {
    uid: { type: `${CEDAR_NAMESPACE}::Resource`, id: resource.id },
    attrs: {
      resourceType: resource.resourceType,
      ownerId: resource.ownerId ?? '',
      departmentId: resource.departmentId ?? '',
    },
    parents: [],
  }

  return [userEntity, resourceEntity]
}

/**
 * 写入 PG / 进 Redis 缓存前的 `cedar-wasm` 严格策略校验：
 * 拦住语法错误、未声明动作、未知模板 ID 或槽位类型不匹配等坏策略，防止运行时绕过静态校验。
 */
export function validatePolicySetWithSchema(
  schema: CedarSchemaJson,
  policies: cedar.PolicySet,
): CedarValidationResult {
  const parseSchema = cedar.checkParseSchema(schema)
  if (parseSchema.type === 'failure') {
    return {
      valid: false,
      errors: parseSchema.errors.map((err) => err.message),
    }
  }

  const parsePolicies = cedar.checkParsePolicySet(policies)
  if (parsePolicies.type === 'failure') {
    return {
      valid: false,
      errors: parsePolicies.errors.map((err) => err.message),
    }
  }

  const result = cedar.validate({
    schema,
    policies,
    validationSettings: { mode: 'strict' },
  })

  if (result.type === 'failure') {
    return {
      valid: false,
      errors: result.errors.map((err) => err.message),
    }
  }

  if (result.validationErrors.length > 0) {
    return {
      valid: false,
      errors: result.validationErrors.map((err) => `[${err.policyId}] ${err.error.message}`),
    }
  }

  return { valid: true, errors: [] }
}

/**
 * 校验待写入 PG / 缓存的 Policy Template 实例链接是否合法且通过严格 Schema 校验。
 */
export function validateTemplateLinksBeforeWrite(
  bundle: AuthzBundle,
  links: readonly AuthzTemplateLink[],
): CedarValidationResult {
  const seenLinkIds = new Set<string>()
  for (const link of links) {
    if (!Object.hasOwn(bundle.templates, link.templateId)) {
      return {
        valid: false,
        errors: [`未知的 Cedar Policy Template："${link.templateId}"`],
      }
    }
    if (
      link.id.trim().length === 0 ||
      link.principalId.trim().length === 0 ||
      link.resourceId.trim().length === 0
    ) {
      return {
        valid: false,
        errors: ['Policy Template 链接缺少必填的 id / principalId / resourceId'],
      }
    }
    if (link.resourceId === GLOBAL_RESOURCE.id) {
      return {
        valid: false,
        errors: [`禁止将 Policy Template 链接绑定到全局保留资源 "${GLOBAL_RESOURCE.id}"`],
      }
    }
    if (
      seenLinkIds.has(link.id) ||
      Object.hasOwn(bundle.staticPolicies, link.id) ||
      Object.hasOwn(bundle.templates, link.id)
    ) {
      return {
        valid: false,
        errors: [`Policy Template 链接 ID 冲突或重复："${link.id}"`],
      }
    }
    seenLinkIds.add(link.id)
  }

  return validatePolicySetWithSchema(bundle.schema, {
    staticPolicies: { ...bundle.staticPolicies },
    templates: { ...bundle.templates },
    templateLinks: toCedarTemplateLinks(links),
  })
}

export interface AuthzEvaluator {
  readonly bundle: AuthzBundle
  readonly isAuthorized: (input: AuthzEvaluationInput) => AuthzDecision
  readonly evaluateAllowedActions: (
    principal: AuthzPrincipalSlice,
    resource: AuthzResourceSlice,
    candidates: readonly Permission[],
    templateLinks?: readonly AuthzTemplateLink[],
  ) => readonly Permission[]
  readonly validateTemplateLinks: (links: readonly AuthzTemplateLink[]) => CedarValidationResult
}

function mapAuthorizationAnswer(answer: cedar.AuthorizationAnswer): AuthzDecision {
  if (answer.type === 'failure') {
    return {
      decision: 'deny',
      allowed: false,
      reason: [],
      errors: answer.errors.map((err) => err.message),
    }
  }

  const allowed =
    answer.response.diagnostics.errors.length === 0 && answer.response.decision === 'allow'
  return {
    decision: allowed ? 'allow' : 'deny',
    allowed,
    reason: answer.response.diagnostics.reason,
    errors: answer.response.diagnostics.errors.map(
      (err) => `[${err.policyId}] ${err.error.message}`,
    ),
  }
}

/**
 * 创建按需切片 AWS Cedar WASM 求值器：
 * - 启动时通过官方 Stateful FFI（`preparseSchema` / `preparsePolicySet`）将 Schema 与静态底线策略预解析并缓存在 WASM 线程局部存储；
 * - 常规请求（无动态 `templateLinks`）走 `statefulIsAuthorized` 并保留完整 `validateRequest: true` 校验，消除每请求全量重序列化与重解析；
 * - 仅实例级 ReBAC 动态链接（`templateLinks.length > 0`）或坏包兜底时回退无状态 `isAuthorized`。
 */
export function createAuthzEvaluator(bundle: AuthzBundle): AuthzEvaluator {
  const staticPolicySet: cedar.PolicySet = {
    staticPolicies: { ...bundle.staticPolicies },
    templates: { ...bundle.templates },
    templateLinks: [],
  }
  const schemaHash = fingerprintJson(bundle.schema)
  const staticPolicySetHash = fingerprintJson(staticPolicySet)

  // 创建时立即预热，确保首个 HTTP 请求零解析开销
  preparsedSchemaCache.acquire(schemaHash, bundle.schema)
  preparsedPolicySetCache.acquire(staticPolicySetHash, staticPolicySet)

  const evaluateWithPreparedEntities = (
    principalId: string,
    action: Permission,
    resourceId: string,
    entities: cedar.Entities,
    cedarLinks: cedar.TemplateLink[],
  ): AuthzDecision => {
    const principalUid: cedar.EntityUid = { type: `${CEDAR_NAMESPACE}::User`, id: principalId }
    const actionUid: cedar.EntityUid = { type: `${CEDAR_NAMESPACE}::Action`, id: action }
    const resourceUid: cedar.EntityUid = { type: `${CEDAR_NAMESPACE}::Resource`, id: resourceId }
    const context: cedar.Context = {
      actionKey: action,
      principalId,
    }

    if (cedarLinks.length === 0) {
      const preparsedSchemaName = preparsedSchemaCache.acquire(schemaHash, bundle.schema)
      const preparsedPolicySetId = preparsedPolicySetCache.acquire(
        staticPolicySetHash,
        staticPolicySet,
      )
      if (preparsedSchemaName !== null && preparsedPolicySetId !== null) {
        return mapAuthorizationAnswer(
          cedar.statefulIsAuthorized({
            principal: principalUid,
            action: actionUid,
            resource: resourceUid,
            context,
            preparsedSchemaName,
            validateRequest: true,
            preparsedPolicySetId,
            entities,
          }),
        )
      }
    }

    return mapAuthorizationAnswer(
      cedar.isAuthorized({
        principal: principalUid,
        action: actionUid,
        resource: resourceUid,
        context,
        schema: bundle.schema,
        validateRequest: true,
        policies: {
          staticPolicies: { ...bundle.staticPolicies },
          templates: { ...bundle.templates },
          templateLinks: cedarLinks,
        },
        entities,
      }),
    )
  }

  const isAuthorized: AuthzEvaluator['isAuthorized'] = (input) => {
    const cedarLinks = input.templateLinks?.length ? toCedarTemplateLinks(input.templateLinks) : []
    const entities = buildSliceEntities(input.principal, input.resource)
    return evaluateWithPreparedEntities(
      input.principal.id,
      input.action,
      input.resource.id,
      entities,
      cedarLinks,
    )
  }

  const evaluateAllowedActions: AuthzEvaluator['evaluateAllowedActions'] = (
    principal,
    resource,
    candidates,
    templateLinks,
  ) => {
    if (candidates.length === 0) {
      return []
    }
    const cedarLinks = templateLinks?.length ? toCedarTemplateLinks(templateLinks) : []
    const entities = buildSliceEntities(principal, resource)
    return candidates.filter(
      (action) =>
        evaluateWithPreparedEntities(principal.id, action, resource.id, entities, cedarLinks)
          .allowed,
    )
  }

  const validateTemplateLinks: AuthzEvaluator['validateTemplateLinks'] = (links) =>
    validateTemplateLinksBeforeWrite(bundle, links)

  return {
    bundle,
    isAuthorized,
    evaluateAllowedActions,
    validateTemplateLinks,
  }
}
