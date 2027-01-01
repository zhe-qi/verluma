import { z } from 'zod'

import {
  createCursorPageSchema,
  createOffsetPageSchema,
  createOffsetQuerySchema,
  ListNavigationSearchSchema,
  MAX_CURSOR_LENGTH,
} from '#core/pagination'
import { IsoDateTimeSchema, UuidSchema } from '#core/primitives'
import {
  AiApprovalStatusSchema,
  AiConversationStatusSchema,
  AiMessageFinishReasonSchema,
  AiMessageRoleSchema,
  AiToolExecutionStatusSchema,
  AiToolRiskTierSchema,
} from '#enums'
import { PermissionSchema } from '#permissions'

import { CreateDictTypeInputSchema } from '../dicts/schema.ts'
import { CreateNoticeInputSchema } from '../notices/schema.ts'
import { DisableDiffSchema, ProposalCardSchema } from '../proposals/schema.ts'

const { code, name } = CreateDictTypeInputSchema.shape
const runView = {
  tabId: UuidSchema,
  viewVersion: z.int().min(1).max(2_147_483_647),
}
export const AiRunViewSchema = z.strictObject(runView)
export const DisableViewSchema = AiRunViewSchema.extend({ selectionVersion: z.int().positive() })
export const DisableSelectionHandoffSchema = DisableViewSchema.extend({ runId: UuidSchema })
export const SyncDisableSelectionInputSchema = DisableViewSchema.extend({
  ids: z.array(UuidSchema).max(100),
})
export const PreviewDisableSelectionInputSchema = DisableSelectionHandoffSchema.extend({
  ids: z.array(UuidSchema).min(2).max(100),
})
export const DisableSelectionPreviewSchema = DisableDiffSchema.pick({ targets: true }).extend({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: IsoDateTimeSchema,
})
export const SubmitDisableSelectionInputSchema = PreviewDisableSelectionInputSchema.extend({
  digest: DisableSelectionPreviewSchema.shape.digest,
  reviewerId: UuidSchema,
})
const runCursor = {
  ...runView,
  runId: UuidSchema,
  version: z.int().positive(),
  callId: UuidSchema,
}

export const VerifyUserSelectionInputSchema = z.strictObject({
  ...runCursor,
  departmentId: UuidSchema,
  status: z.literal('disabled'),
  ids: z.array(UuidSchema).max(100),
})
export const AiUserSelectionSchema = VerifyUserSelectionInputSchema.extend({
  expiresAt: IsoDateTimeSchema,
})
export const VerifiedUserSelectionSchema = z.strictObject({ count: z.int().min(0).max(100) })

export const StartAiRunInputSchema = z.strictObject({
  ...runView,
  intent: z.string().trim().min(1).max(500),
  requireReference: z.literal(true).optional(),
})
export type StartAiRunInput = z.infer<typeof StartAiRunInputSchema>

export const ContinueAiRunInputSchema = z.strictObject({
  ...runCursor,
  receipt: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('resume'), operationId: UuidSchema.optional() }),
    z.strictObject({ type: z.literal('inspectReference') }),
    z.strictObject({ type: z.literal('confirmReference') }),
    z.strictObject({ type: z.literal('waiveReference') }),
    z.strictObject({ type: z.literal('confirmWaiver') }),
    z.strictObject({ type: z.literal('clarified'), code, name }),
    z.strictObject({ type: z.literal('changeGoal'), code, name, prefill: z.boolean() }),
    z.strictObject({ type: z.literal('opened'), id: UuidSchema }),
    z.strictObject({ type: z.literal('drafted'), operationId: UuidSchema.optional() }),
    z.strictObject({
      type: z.literal('submitting'),
      operationId: UuidSchema,
      values: CreateDictTypeInputSchema.strict(),
    }),
    z.strictObject({ type: z.literal('discardDraft'), operationId: UuidSchema }),
    z.strictObject({
      type: z.literal('closeUnverified'),
      attemptId: UuidSchema,
      checked: z.literal(true),
    }),
    z.strictObject({ type: z.literal('saved'), id: UuidSchema }),
    z.strictObject({ type: z.literal('saveUnknown') }),
    z.strictObject({
      type: z.literal('reconcile'),
      attemptId: UuidSchema,
      id: UuidSchema.optional(),
    }),
    z.strictObject({ type: z.literal('blocked'), operationId: UuidSchema.optional() }),
    z.strictObject({ type: z.literal('cancelled'), operationId: UuidSchema.optional() }),
  ]),
})
export type ContinueAiRunInput = z.infer<typeof ContinueAiRunInputSchema>

/** 仅返回原页面已知的对象。未对账的保存独立于当前目标，改口或停止都不会清除。 */
export const AiRunProgressSchema = z.strictObject({
  goalVersion: z.int().positive(),
  remainingGoals: z.int().nonnegative().optional(),
  remainingReferences: z.int().nonnegative().optional(),
  referenceRequired: z.literal(true).optional().describe('用户明确要求核对依据，不能跳过'),
  remainingReads: z.int().nonnegative(),
  checkedAt: IsoDateTimeSchema.optional(),
  operationId: UuidSchema.optional(),
  confirmSave: z.literal(true).optional(),
  saves: z.array(
    z.strictObject({
      attemptId: UuidSchema,
      code,
      goalVersion: z.int().positive(),
      status: z.enum(['unknown', 'verified', 'closed']),
      checkedAt: IsoDateTimeSchema.optional(),
    }),
  ),
})

/** 页面只能回报动作结果。是否命中、是否已保存由服务端核实。 */
export const AiRunSchema = z.strictObject({
  ...runCursor,
  expiresAt: IsoDateTimeSchema,
  // 仅当轮交给本人打开原文，禁止复制到持久化任务、聊天历史和恢复指针。
  transientReference: z.string().min(1).max(4096).optional(),
  transientReferences: z.array(z.string().min(1).max(4096)).min(2).max(8).optional(),
  progress: AiRunProgressSchema.optional(),
  action: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('reference'),
      code,
      name: name.nullable(),
      status: z.enum([
        'pending',
        'evidence',
        'partial',
        'refuted',
        'conflict',
        'unknown',
        'stale',
        'unavailable',
        'waive',
      ]),
    }),
    z.strictObject({ type: z.literal('clarify'), code: code.optional(), name: name.optional() }),
    z.strictObject({ type: z.literal('open'), id: UuidSchema, code }),
    z.strictObject({ type: z.literal('draft'), code, name }),
    z.strictObject({ type: z.literal('awaitSave'), code }),
    z.strictObject({
      type: z.literal('done'),
      result: z.enum([
        'opened',
        'verified',
        'exhausted',
        'found',
        'notFound',
        'unverified',
        'closed',
        'blocked',
        'cancelled',
      ]),
      code: code.optional(),
    }),
  ]),
})
export type AiRun = z.infer<typeof AiRunSchema>

const ModelIdSchema = z.string().trim().min(1).max(128)
export const AiReasoningEffortSchema = z.enum(['off', 'low', 'high', 'max'])
export type AiReasoningEffort = z.infer<typeof AiReasoningEffortSchema>

const modelOptions = {
  modelId: ModelIdSchema.optional(),
  reasoningEffort: AiReasoningEffortSchema.optional(),
}

export const AiPathnameSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?$/)

/** 客户端按已注册的页面和当前权限判定能否跳转。 */
export const AiNavigationSchema = z
  .strictObject({
    pathname: AiPathnameSchema,
    search: ListNavigationSearchSchema.extend({
      view: z.literal('all').optional().describe('仅用户管理支持，排除默认视图的隐式筛选'),
    }).optional(),
  })
  .refine(({ pathname, search }) => !search?.view || pathname === '/system/users')

export const AiFormViewSchema = AiRunViewSchema.extend({ draftRevision: z.int().nonnegative() })
const formPointer = AiFormViewSchema.extend({
  pathname: AiPathnameSchema,
  runId: UuidSchema,
  operationId: UuidSchema.optional(),
})
export const AiFormFieldsSchema = z.record(
  z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/),
  z.string().max(50_000),
)
export const AiFormRunSchema = formPointer.extend({
  expiresAt: IsoDateTimeSchema,
  fields: AiFormFieldsSchema,
  // 仅供当前页面核对。恢复指针与保存回执均不携带引用。
  transientReferences: z.array(z.string().min(1).max(4096)).min(1).max(8).optional(),
})
export const FinishFormRunInputSchema = formPointer.extend({
  receipt: z.discriminatedUnion('type', [
    z.strictObject({ type: z.enum(['cancelled', 'blocked', 'resume']) }),
    z.strictObject({
      type: z.literal('submitting'),
      operationId: UuidSchema,
      confirmedReference: z.literal(true).optional(),
      values: CreateNoticeInputSchema.strict().refine(
        (input) => !input.publishNow,
        '仅可保存公告草稿',
      ),
    }),
    z.strictObject({
      type: z.literal('closeUnverified'),
      operationId: UuidSchema,
      checked: z.literal(true),
    }),
    z.strictObject({
      type: z.literal('saved'),
      id: UuidSchema,
      updatedAt: IsoDateTimeSchema,
      values: AiFormFieldsSchema,
    }),
  ]),
})
export const FormRunResultSchema = z.strictObject({
  result: z
    .enum([
      'waiting',
      'submitting',
      'verified',
      'unverified',
      'closed',
      'blocked',
      'cancelled',
      'notSubmitted',
    ])
    .describe('notSubmitted 只表示公告任务到期、服务端核实无登记和业务收据并封存了原操作号'),
})
export const AiRouteContextSchema = z.strictObject({
  pathname: AiPathnameSchema,
})
export type AiRouteContext = z.infer<typeof AiRouteContextSchema>

export const PredictAiMessageInputSchema = z.strictObject({
  conversationId: UuidSchema,
  messageId: UuidSchema,
  routeContext: AiRouteContextSchema.optional(),
})
export type PredictAiMessageInput = z.infer<typeof PredictAiMessageInputSchema>

export const AiClarificationPointerSchema = z.strictObject({
  runId: UuidSchema,
  version: z.int().positive(),
})

export const AiTaskMessageSchema = z.strictObject({
  conversationId: UuidSchema,
  messageId: UuidSchema,
})
export const AiProposalProgressSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unknown') }),
  ProposalCardSchema.pick({ id: true, state: true, version: true, jobStatus: true }).extend({
    status: z.literal('located'),
  }),
])
export const AiTaskPreferencePointerSchema = z.strictObject({
  messageId: UuidSchema,
  version: z.int().positive(),
  callId: UuidSchema,
})
export const SetAiTaskPreferencesSchema = AiTaskMessageSchema.extend({
  version: z.int().nonnegative(),
  callId: UuidSchema.optional(),
  preferences: z
    .strictObject({
      answerOnly: z.boolean(),
      style: z.enum(['brief', 'steps']),
    })
    .nullable(),
})

export const AiChatRequestSchema = z.discriminatedUnion('trigger', [
  z.object({
    trigger: z.literal('submit-message'),
    conversationId: UuidSchema.optional(),
    ...modelOptions,
    message: z.object({
      id: UuidSchema,
      text: z.string().trim().min(1).max(8000),
    }),
    routeContext: AiRouteContextSchema.optional(),
    formView: AiFormViewSchema.optional(),
    disableView: DisableViewSchema.optional(),
    selectionView: AiRunViewSchema.optional(),
    dictView: AiRunViewSchema.optional(),
    browserPageRead: z.literal(true).optional(),
    pageProtocol: z.literal(2).optional(),
    answerOnly: z.literal(true).optional(),
    taskPreferences: AiTaskPreferencePointerSchema.optional(),
    pageView: AiRunViewSchema.optional(),
    clarification: AiClarificationPointerSchema.optional(),
  }),
  z.object({
    trigger: z.literal('approve-tool'),
    conversationId: UuidSchema,
    executionId: UuidSchema,
    ...modelOptions,
  }),
  z.object({
    trigger: z.literal('reject-tool'),
    conversationId: UuidSchema,
    executionId: UuidSchema,
    ...modelOptions,
    reason: z.string().trim().max(500).optional(),
  }),
])

export const AiModelsSchema = z.array(
  z.object({
    id: ModelIdSchema,
    label: z.string(),
    providerName: z.string(),
    contextWindowTokens: z.int().positive().optional(),
    supportsReasoning: z.boolean(),
    supportsReasoningEffort: z.boolean().optional(),
    supportsTools: z.boolean(),
    supportsPredictions: z.boolean().optional(),
    isDefault: z.boolean(),
  }),
)

export const AiConversationSchema = z.object({
  id: UuidSchema,
  title: z.string(),
  status: AiConversationStatusSchema,
  modelId: ModelIdSchema,
  messageCount: z.int().nonnegative(),
  lastMessageAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
})

export const AiAuditConversationSchema = AiConversationSchema.extend({
  userId: UuidSchema,
  departmentId: UuidSchema.nullable(),
  deletedAt: IsoDateTimeSchema.nullable(),
  entryRoute: z.string().nullable(),
  totalInputTokens: z.int().nonnegative(),
  totalOutputTokens: z.int().nonnegative(),
})

export const AiConversationIdInputSchema = z.object({ id: UuidSchema })
export const GetAiConversationInputSchema = AiConversationIdInputSchema.extend({
  approvalExecutionIds: z.array(UuidSchema).max(50).optional(),
})
export const RenameAiConversationInputSchema = AiConversationIdInputSchema.extend({
  title: z.string().trim().min(1).max(200),
})
export type RenameAiConversationInput = z.infer<typeof RenameAiConversationInputSchema>

export const ListAiConversationsInputSchema = createOffsetQuerySchema(
  ['lastMessageAt', 'createdAt'],
  { sortBy: 'lastMessageAt' },
)
export type ListAiConversationsInput = z.infer<typeof ListAiConversationsInputSchema>
export const ListAiConversationsOutputSchema = createOffsetPageSchema(AiConversationSchema)

export const ListAiAuditConversationsInputSchema = createOffsetQuerySchema(
  ['lastMessageAt', 'createdAt'],
  { sortBy: 'createdAt' },
).extend({
  userId: UuidSchema.optional(),
  departmentId: UuidSchema.optional(),
  status: AiConversationStatusSchema.optional(),
})
export type ListAiAuditConversationsInput = z.infer<typeof ListAiAuditConversationsInputSchema>
export const ListAiAuditConversationsOutputSchema =
  createOffsetPageSchema(AiAuditConversationSchema)

export const ListAiMessagesInputSchema = AiConversationIdInputSchema.extend({
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  limit: z.int().min(1).max(50).default(30),
})
export type ListAiMessagesInput = z.infer<typeof ListAiMessagesInputSchema>

const JsonSchema = z.json()

export const AiScopeSnapshotSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('NONE') }),
  z.strictObject({ kind: z.literal('ALL') }),
  z.strictObject({ kind: z.literal('DEPT_SET'), departmentIds: z.array(UuidSchema) }),
  z.strictObject({ kind: z.literal('DEPT'), departmentId: UuidSchema }),
  z.strictObject({ kind: z.literal('SELF') }),
])
export type AiScopeSnapshot = z.infer<typeof AiScopeSnapshotSchema>

export const AiExecutionSnapshotSchema = z.strictObject({
  projectionVersion: z.literal('v3'),
  /** 仅在写入时比对实际业务范围，不进入模型、卡片或审计投影。 */
  confirmationScopeHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  fieldProjection: z
    .strictObject({
      version: z.string().min(1),
      modelDigest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  requiredReadPermissions: z.array(PermissionSchema).min(1),
  redactFieldsHash: z.string().regex(/^[a-f0-9]{64}$/),
  egressPolicyId: z.string().min(1),
  cardArgs: JsonSchema,
  cardResult: JsonSchema,
  modelArgs: JsonSchema,
  modelOutput: JsonSchema,
})
export type AiExecutionSnapshot = z.infer<typeof AiExecutionSnapshotSchema>

export const AiResourceTypeSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,63}$/)

export const AiWriteProposalSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('update'),
    actionLabel: z.string(),
    target: z.strictObject({
      resourceType: AiResourceTypeSchema,
      resourceId: UuidSchema,
      displayName: z.string(),
    }),
    changes: z.array(
      z.strictObject({
        field: z.string(),
        label: z.string(),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    ),
    /** 审批执行时在同一事务内核对冻结值，防止覆盖审批等待期间的变更。 */
    precondition: z.strictObject({
      expectedUpdatedAt: IsoDateTimeSchema,
      expectedValues: z.record(z.string(), JsonSchema),
    }),
    riskNote: z.string().optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    kind: z.literal('create'),
    actionLabel: z.string(),
    target: z.strictObject({
      resourceType: AiResourceTypeSchema,
      parentResourceId: UuidSchema.nullable(),
      displayName: z.string(),
    }),
    previewFields: z.array(
      z.strictObject({
        field: z.string(),
        label: z.string(),
        value: z.string().nullable(),
      }),
    ),
    riskNote: z.string().optional(),
  }),
])
export type AiWriteProposal = z.infer<typeof AiWriteProposalSchema>

/** 构建模型输入时由服务端随工具 Part 一起记录，跨页通过触发消息读取。 */
export const AiToolProjectionSourceSchema = z.object({
  executionId: UuidSchema,
  requiredReadPermission: PermissionSchema,
  projectionVersion: z.string(),
  projectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
})

export const AiStoredToolPartSchema = AiToolProjectionSourceSchema.extend({
  type: z.string().regex(/^tool-.+$/),
  retention: z.literal('current').optional(),
})

export const AiMessageTextPartSchema = z.object({
  type: z.enum(['text', 'reasoning']),
  text: z.string(),
})

export const AiContextUsageSchema = z.object({
  modelId: ModelIdSchema,
  usedTokens: z.int().nonnegative(),
})

export const AiHiddenHistorySchema = z.object({
  visibility: z.literal('hidden'),
  notice: z.literal('历史业务数据已隐藏'),
})

const AiToolExecutionStateSchema = z.object({
  executionId: UuidSchema,
  approvalStatus: AiApprovalStatusSchema,
  executionStatus: AiToolExecutionStatusSchema,
  expiresAt: IsoDateTimeSchema.nullable(),
})

const AiVisibleToolCardSchema = AiToolExecutionStateSchema.extend({
  visibility: z.literal('current'),
  notice: z.literal('当前可见结果'),
  toolName: z.string(),
  args: JsonSchema,
  result: JsonSchema,
  conversationId: UuidSchema.optional(),
  riskTier: z.literal('write').optional(),
  changeSummary: z.string().optional(),
  proposal: AiWriteProposalSchema.optional(),
})
export const AiToolCardSchema = z.discriminatedUnion('visibility', [
  AiHiddenHistorySchema,
  AiVisibleToolCardSchema,
])
export type AiToolCard = z.infer<typeof AiToolCardSchema>

export const AiActionableToolErrorSchema = z.strictObject({
  code: z.enum([
    'INVALID_INPUT',
    'AMBIGUOUS_MATCH',
    'NOT_FOUND',
    'PERMISSION_DENIED',
    'CONFLICT',
    'IMMUTABLE_RESOURCE',
    'UNAVAILABLE',
  ]),
  message: z.string().max(300),
  hint: z.string().max(400).optional(),
  candidates: z
    .array(
      z.strictObject({
        id: UuidSchema,
        label: z.string().max(120),
        code: z.string().max(64).optional(),
      }),
    )
    .max(5)
    .optional(),
  retryable: z.boolean(),
})
export type AiActionableToolError = z.infer<typeof AiActionableToolErrorSchema>

export const AiToolExecutionOutputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('card'), card: AiToolCardSchema }),
  z.strictObject({ kind: z.literal('recoverable_error'), error: AiActionableToolErrorSchema }),
])
export type AiToolExecutionOutput = z.infer<typeof AiToolExecutionOutputSchema>

export const AiConversationDetailSchema = AiConversationSchema.extend({
  taskPreferences: z
    .strictObject({
      pointer: AiTaskPreferencePointerSchema,
      preferences: SetAiTaskPreferencesSchema.shape.preferences,
      expiresAt: IsoDateTimeSchema,
    })
    .optional(),
  pendingApprovals: z.array(AiToolCardSchema),
  approvalOutcomes: z.array(
    AiToolExecutionStateSchema.pick({ executionId: true, executionStatus: true }).extend({
      toolName: z.string(),
    }),
  ),
})

const AiMessagePositionSchema = z.object({
  id: UuidSchema,
  sequence: z.int().positive(),
})
const AiMessageMetadataSchema = AiMessagePositionSchema.extend({
  role: AiMessageRoleSchema,
  createdAt: IsoDateTimeSchema,
})
export const AiMessageSchema = AiMessageMetadataSchema.extend({
  // 旧消息无法确定隐藏原因。仅目录提供无副作用的重新查询入口。
  currentOnly: z.enum(['catalog', 'query']).optional(),
  // 仅允许同一身份在后台复核期间预览正文，缺省时必须等复核完成。
  cachePreview: z.literal(true).optional(),
  content: z.discriminatedUnion('visibility', [
    AiHiddenHistorySchema,
    z.object({
      visibility: z.literal('visible'),
      parts: z.array(AiMessageTextPartSchema),
      contextUsage: AiContextUsageSchema.optional(),
    }),
  ]),
  toolCards: z.array(AiToolCardSchema),
})
export const ListAiMessagesOutputSchema = createCursorPageSchema(AiMessageSchema)

export const AiAuditMessageSchema = AiMessageMetadataSchema.extend({
  departmentId: UuidSchema.nullable(),
  parts: z.array(JsonSchema),
  sourceExecutionIds: z.array(UuidSchema).nullable(),
  searchText: z.string(),
  modelId: z.string().nullable(),
  finishReason: AiMessageFinishReasonSchema.nullable(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  latencyMs: z.int().nonnegative().nullable(),
  traceId: z.string(),
})
export const ListAiAuditMessagesOutputSchema = createCursorPageSchema(
  z.discriminatedUnion('visibility', [
    AiMessagePositionSchema.extend(AiHiddenHistorySchema.shape),
    AiAuditMessageSchema.extend({
      visibility: z.literal('visible'),
      auditLogIds: z.array(UuidSchema),
    }),
  ]),
)

export const AiAuditToolExecutionSchema = z.object({
  id: UuidSchema,
  conversationId: UuidSchema,
  messageId: UuidSchema.nullable(),
  toolCallId: z.string(),
  actorId: UuidSchema,
  departmentId: UuidSchema.nullable(),
  toolName: z.string(),
  riskTier: AiToolRiskTierSchema,
  requiredPermission: z.string(),
  argsJson: JsonSchema,
  approvalStatus: AiApprovalStatusSchema,
  approvedBy: UuidSchema.nullable(),
  approvedAt: IsoDateTimeSchema.nullable(),
  expiresAt: IsoDateTimeSchema.nullable(),
  executionStatus: AiToolExecutionStatusSchema,
  resultSummary: JsonSchema.nullable(),
  proposal: AiWriteProposalSchema.nullable().optional(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  durationMs: z.int().nonnegative().nullable(),
  traceId: z.string(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
})

export const ListAiAuditToolExecutionsInputSchema = createOffsetQuerySchema(['createdAt'], {
  sortBy: 'createdAt',
}).extend({
  conversationId: UuidSchema.optional(),
  auditLogId: UuidSchema.optional(),
  toolName: z.string().trim().min(1).max(128).optional(),
  riskTier: AiToolRiskTierSchema.optional(),
  approvalStatus: AiApprovalStatusSchema.optional(),
  executionStatus: AiToolExecutionStatusSchema.optional(),
})
export type ListAiAuditToolExecutionsInput = z.infer<typeof ListAiAuditToolExecutionsInputSchema>
export const ListAiAuditToolExecutionsOutputSchema = createOffsetPageSchema(
  z.discriminatedUnion('visibility', [
    AiHiddenHistorySchema,
    AiAuditToolExecutionSchema.extend({
      visibility: z.literal('visible'),
      auditLogIds: z.array(UuidSchema),
    }),
  ]),
)

export const AI_PAGE_READ_TOOL = 'readPageContext'
export const AI_PAGE_SELECTION_LIMIT = 20
export const AI_NAVIGATION_TIMEOUT_MS = 15_000
export const AiPageReadTargetSchema = z.strictObject({
  pathname: AiNavigationSchema.shape.pathname.optional().describe('省略时读取当前页面'),
  field: z
    .enum(['filters', 'selection'])
    .describe('只读取筛选条件或选中项。选中项截断时，返回的 ID 仅代表部分选择。'),
})

const navigationIdentity = z.strictObject({
  conversationId: UuidSchema,
  taskId: UuidSchema,
  callId: z.string().min(1).max(256),
  activationId: UuidSchema,
})
export const AiPageReadRequestSchema = AiPageReadTargetSchema.extend({
  requestId: UuidSchema,
  navigation: navigationIdentity
    .extend({
      search: AiNavigationSchema.shape.search,
      inherit: z.boolean(),
      confirmScope: z.literal(true).optional(),
      clear: z
        .array(z.enum(['keyword', 'status']))
        .max(2)
        .optional(),
      waitFor: z.enum(['activated', 'filters', 'list']),
    })
    .optional(),
})
export const AiPageReadResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.literal('scope').optional() }),
  z
    .strictObject({
      status: z.literal('available'),
      pathname: AiNavigationSchema.shape.pathname,
      title: z.string().max(128),
      activeFilters: z.record(z.string().max(64), z.string().max(500)).optional(),
      selectedIds: z.array(UuidSchema).max(AI_PAGE_SELECTION_LIMIT).optional(),
      selectedCount: z.int().nonnegative().optional(),
    })
    .refine(({ selectedIds, selectedCount, activeFilters }) => {
      if (!selectedIds) {
        return selectedCount === undefined
      }
      return (
        activeFilters === undefined &&
        selectedCount !== undefined &&
        selectedIds.length === Math.min(selectedCount, AI_PAGE_SELECTION_LIMIT) &&
        new Set(selectedIds).size === selectedIds.length
      )
    }, '选中项与总量不一致'),
])
export const AiPageReadResponseSchema = z.strictObject({
  trigger: z.literal('provide-page-context'),
  requestId: UuidSchema,
  navigation: navigationIdentity
    .extend({
      ready: z.enum(['activated', 'filters', 'list', 'unavailable']),
    })
    .optional(),
  result: AiPageReadResultSchema,
})
export type AiPageReadResult = z.infer<typeof AiPageReadResultSchema>

export const AiMemoryPreferenceSchema = z.enum([
  'table',
  'list',
  'examples',
  'definition',
  'checklist',
  'summary',
])
export const AiMemoryStateSchema = z.strictObject({
  available: z.boolean(),
  enabled: z.boolean(),
  version: z.int().nonnegative(),
  preference: AiMemoryPreferenceSchema.nullable(),
  status: z.enum(['empty', 'pending', 'saved']),
  cleanupPending: z.boolean(),
})
export type AiMemoryState = z.infer<typeof AiMemoryStateSchema>
export const ChangeAiMemorySchema = z.strictObject({
  expectedVersion: z.int().nonnegative(),
  change: AiMemoryPreferenceSchema.or(z.enum(['pause', 'resume', 'delete'])),
})
export type ChangeAiMemory = z.infer<typeof ChangeAiMemorySchema>
