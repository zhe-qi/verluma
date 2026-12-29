import { z } from 'zod'

import { UuidSchema } from '#core/primitives'

const identifier = z.string().trim().min(1).max(256)
const unique = (values: readonly string[]) => new Set(values).size === values.length
export const EnterpriseMappingSchema = z
  .strictObject({
    roots: z.array(identifier).min(1),
    departments: z
      .array(z.strictObject({ externalId: identifier, departmentId: UuidSchema }))
      .min(1),
    primaryOverrides: z.array(z.strictObject({ subjectId: identifier, externalId: identifier })),
    links: z.array(z.strictObject({ subjectId: identifier, userId: UuidSchema })),
    allowCreate: z.boolean(),
    reactivate: z.array(identifier).refine(unique).optional(),
    releaseHold: z.array(identifier).refine(unique).optional(),
    excluded: z.array(identifier).refine(unique).optional(),
    rules: z.array(
      z.strictObject({
        id: identifier,
        externalId: identifier,
        roleId: UuidSchema,
        kind: z.enum(['member', 'leader', 'role']),
        externalRoleId: identifier.optional(),
      }),
    ),
  })
  .refine(
    (m) =>
      unique(m.departments.map((d) => d.externalId)) &&
      unique(m.departments.map((d) => d.departmentId)) &&
      unique(m.primaryOverrides.map((x) => x.subjectId)) &&
      unique(m.links.map((x) => x.subjectId)) &&
      unique(m.links.map((x) => x.userId)) &&
      unique([...(m.reactivate ?? []), ...(m.releaseHold ?? []), ...(m.excluded ?? [])]) &&
      !m.links.some((link) => m.excluded?.includes(link.subjectId)) &&
      unique(m.rules.map((x) => x.id)) &&
      m.rules.every(
        (r) =>
          m.departments.some((d) => d.externalId === r.externalId) &&
          (r.kind === 'role') === (r.externalRoleId !== undefined),
      ),
  )
export type EnterpriseMapping = z.infer<typeof EnterpriseMappingSchema>

export const EnterpriseApplicationSchema = z.strictObject({
  platform: z.enum(['dingtalk', 'feishu', 'wecom']),
  enterpriseId: identifier,
  appId: identifier,
})
export const EnterpriseConnectorSchema = z.strictObject({ id: UuidSchema })
export const ApproveRecoveryInputSchema = EnterpriseConnectorSchema.extend({
  subjectId: identifier,
  requestId: UuidSchema,
})
export const PreviewEnterpriseInputSchema = EnterpriseConnectorSchema.extend({
  mapping: EnterpriseMappingSchema,
})
export const ConfirmEnterpriseInputSchema = PreviewEnterpriseInputSchema.extend({
  proof: z.string().regex(/^[a-f0-9]{64}$/),
})
const runState = z.enum(['preview', 'applied', 'blocked', 'failed'])
export const EnterpriseStatusSchema = z.strictObject({
  configured: z.boolean(),
  applications: z.array(EnterpriseApplicationSchema),
  connectors: z.array(
    EnterpriseApplicationSchema.extend({
      id: UuidSchema,
      lastSuccessAt: z.iso.datetime().nullable(),
      lastState: runState.or(z.literal('running')).nullable(),
      reason: z.string().nullable(),
      mapping: EnterpriseMappingSchema.nullable(),
    }),
  ),
})
const reportedGrant = z.strictObject({
  roleId: UuidSchema,
  roleName: z.string().optional(),
  departmentId: UuidSchema,
  departmentName: z.string().optional(),
  sourceId: z.string(),
})
export const EnterpriseSyncResultSchema = z.strictObject({
  state: runState.or(z.literal('duplicate')),
  reason: z.string().optional(),
  proof: z.string().optional(),
  expansions: z.int().nonnegative().optional(),
  summary: z
    .array(
      z.strictObject({
        subjectId: z.string(),
        outcome: z.enum(['applied', 'held', 'skipped']).optional(),
        conflict: z.string().optional(),
        canReactivate: z.boolean().optional(),
        canReleaseHold: z.boolean().optional(),
        boundUserId: UuidSchema.optional(),
        canUnlink: z.boolean().optional(),
        unlinking: z.boolean().optional(),
        reactivating: z.boolean().optional(),
        manualReview: z
          .array(
            z.strictObject({
              roleId: UuidSchema,
              roleCode: z.string(),
              departmentId: UuidSchema.nullable(),
            }),
          )
          .optional(),
        userId: UuidSchema.optional(),
        status: z.string().optional(),
        departmentIds: z.array(UuidSchema).optional(),
        departments: z.array(z.strictObject({ id: UuidSchema, name: z.string() })).optional(),
        primaryId: UuidSchema.nullable().optional(),
        add: z.array(reportedGrant).optional(),
        removedGrants: z.array(reportedGrant).optional(),
        remove: z.array(z.string()).optional(),
        unresolved: z.array(z.string()).optional(),
        blocked: z.boolean().optional(),
      }),
    )
    .optional(),
})
export type EnterpriseStatus = z.infer<typeof EnterpriseStatusSchema>
export type EnterpriseSyncResult = z.infer<typeof EnterpriseSyncResultSchema>

const version = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((v) => v.length < 19 || v <= '9223372036854775807')
export const InspectEnterpriseInputSchema = EnterpriseConnectorSchema.extend({
  roots: z.array(identifier).min(1).max(100),
  roleIds: z.array(identifier).max(100),
})
export const EnterpriseInspectionSchema = z.strictObject({
  complete: z.boolean(),
  reason: z.string().optional(),
  departments: z.array(
    z.strictObject({
      externalId: identifier,
      parentId: identifier.nullable(),
      name: z.string().optional(),
    }),
  ),
  members: z.array(
    z.strictObject({
      subjectId: identifier,
      departmentIds: z.array(identifier),
      primaryId: identifier.nullable(),
      leaderDepartmentIds: z.array(identifier),
      status: z.enum(['active', 'left', 'out_of_scope']),
      roleIds: z.array(identifier),
      boundUserId: UuidSchema.optional(),
      canUnlink: z.boolean().optional(),
    }),
  ),
  capabilities: z.array(
    z.strictObject({
      key: z.enum(['departments', 'members', 'primary', 'leaders', 'roles', 'events']),
      state: z.enum(['available', 'unverified', 'limited']),
      detail: z.string(),
    }),
  ),
})
export const HistoryEnterpriseInputSchema = EnterpriseConnectorSchema.extend({
  before: version.optional(),
})
export const EnterpriseHistorySchema = z.strictObject({
  items: z.array(
    z.strictObject({
      version,
      createdAt: z.iso.datetime(),
      state: runState.or(z.literal('running')),
      trigger: z.string(),
      reason: z.string().optional(),
      processed: z.int().nonnegative(),
      total: z.int().nonnegative(),
      resumable: z.boolean(),
      summary: EnterpriseSyncResultSchema.shape.summary.unwrap(),
      mapping: EnterpriseMappingSchema.nullable(),
    }),
  ),
  next: version.nullable(),
})
export const ResumeEnterpriseInputSchema = EnterpriseConnectorSchema.extend({ version })
export const ReconcileEnterpriseInputSchema = EnterpriseConnectorSchema.extend({
  subjectId: identifier.optional(),
  externalDepartmentId: identifier.optional(),
}).refine(({ subjectId, externalDepartmentId }) => !(subjectId && externalDepartmentId))
export type EnterpriseHistory = z.infer<typeof EnterpriseHistorySchema>
export type EnterpriseInspection = z.infer<typeof EnterpriseInspectionSchema>
