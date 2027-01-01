import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { allowedOrgMetrics } from '#features/dashboard/ai.logic'
import { createAiCapabilityRegistry, projectModelFields } from '#shared/ai/capabilities'
import { createTurnBudget } from '#shared/ai/turn-budget'
import {
  adminContract,
  createWorkbenchPreset,
  applyWorkbenchEdits,
  isPermission,
  encodeCursor,
  type AiScopeSnapshot,
  type Permission,
} from '@verluma/contract'

import { layoutClarification, layoutTools } from './ai.logic.ts'
import {
  AI_SYSTEM_PROMPT,
  AI_TEXT_PROMPT,
  AI_SNAPSHOT_PROJECTION_VERSION,
  currentToolCard,
  hasAuditProposalReadScope,
  hasAuditReadPayloadScope,
  messageExecutionIds,
  replayMessage,
  canShowAuditMessage,
  buildRuntimeContextData,
  canAccessExecutionSnapshot,
  canonicalRedactFieldsString,
  classifyAiBoundaryError,
  isScopeSubsumedBy,
  redactAiFieldsWithStats,
  toScopeSnapshot,
  type AiJson,
  aiToolContext,
  buildModelContextWindow,
  canonicalProjection,
  estimateAiTokens,
  makeAiUserContext,
  parseMessageCursor,
  preferenceTopics,
} from './logic.ts'
import { digestAiModelProjection } from './service.ts'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())

describe('AI 会话消息纯逻辑', () => {
  it('编辑工具只提供本人可见目录，重名卡按结构化参数澄清', () => {
    const owner = new Set(['ai:use'])
    const tools = layoutTools(owner)
    expect(tools.map((item) => item.riskTier)).toEqual(['read', 'read', 'preference'])
    expect(JSON.stringify(tools)).not.toMatch(/activeUsers|asyncHealthRate|Radar|removeHidden/)
    const caps = { audit: false, ops: false }
    const base = createWorkbenchPreset(caps)
    const both = applyWorkbenchEdits(
      base,
      [
        {
          op: 'add',
          id: 'another',
          card: {
            type: 'Metric',
            props: { key: 'loginSuccessRate', scope: 'personal', width: 'half', range: '7d' },
          },
        },
      ],
      caps,
    )
    const ask = { ask: { id: 'another', operation: 'remove' } }
    expect(layoutClarification(ask, base)).toBeUndefined()
    expect(layoutClarification(ask, both)?.question).toContain('哪一张')
  })

  it('合法序号游标往返且只能用于原会话', async () => {
    await fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.integer({ min: 1, max: 2_147_483_647 }),
        (conversationId, anotherId, sequence) => {
          fc.pre(conversationId !== anotherId)
          const cursor = encodeCursor({ id: conversationId, sortByVal: sequence })
          expect(parseMessageCursor(cursor, conversationId)).toEqual({ kind: 'decoded', sequence })
          expect(parseMessageCursor(cursor, anotherId)).toEqual({ kind: 'invalid' })
        },
      ),
    )
  })

  it('模型投影的 JSON 属性顺序变化不改变摘要输入，数组顺序仍有意义', async () => {
    await fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (object) => {
        const reordered = Object.fromEntries(Object.entries(object).reverse())
        expect(canonicalProjection(z.json().parse(object))).toBe(
          canonicalProjection(z.json().parse(reordered)),
        )
      }),
    )
    expect(digestAiModelProjection({ first: 1, second: 2 })).toEqual(
      digestAiModelProjection({ second: 2, first: 1 }),
    )
    expect(canonicalProjection([1, 2])).not.toBe(canonicalProjection([2, 1]))
  })
})

describe('AI 出站窗口不变量', () => {
  it('递归字段过滤不会污染卡片数据，模型仅接收必要字段', async () => {
    await fc.assert(
      fc.property(fc.string(), fc.string(), (name, secret) => {
        const card = {
          items: [{ id: 'user-id', name, email: secret, departmentId: 'department-id' }],
          pagination: { total: 1, secret },
        }
        expect(
          projectModelFields(card, ['id', 'name', 'departmentId'], new Set(['name', 'secret'])),
        ).toEqual({
          value: {
            items: [{ id: 'user-id', departmentId: 'department-id' }],
            pagination: { total: 1 },
          },
          hits: 2,
        })
        expect(card.items[0]).toMatchObject({ name, email: secret })
      }),
    )
  })

  it('小窗口内保留当前输入，原子裁剪调用和结果并折叠早期列表', async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 500 }), { minLength: 3, maxLength: 15 }),
        fc.integer({ min: 1200, max: 5000 }),
        fc.boolean(),
        (names, contextWindowTokens, supportsTools) => {
          const history = names.map((name, i) =>
            aiToolContext(
              'queryUsers',
              `call-${i}`,
              { keyword: name },
              { items: [{ name }] },
              `execution-${i}`,
              i < names.length - 2,
            ),
          )
          const current = makeAiUserContext('当前请求')
          const maxOutputTokens = 128
          const maxMessages = 17
          const instructions = supportsTools ? AI_SYSTEM_PROMPT : AI_TEXT_PROMPT
          const toolTokens = supportsTools ? 80 : 0
          const budget = Math.min(
            2000,
            contextWindowTokens -
              maxOutputTokens -
              estimateAiTokens(instructions) -
              toolTokens -
              192,
          )
          const result = buildModelContextWindow({
            instructions,
            current,
            history,
            supportsTools,
            contextWindowTokens,
            maxOutputTokens,
            maxInputTokens: 2000,
            toolTokens,
            maxMessages,
          })
          const insufficient = budget < estimateAiTokens(current.messages[0]) + 24
          expect(result === null).toBe(insufficient)
          if (result === null) {
            return
          }
          expect(result.messages.at(-1)).toEqual(current.messages[0])
          expect(result.tokens + maxOutputTokens).toBeLessThanOrEqual(contextWindowTokens)
          expect(result.messages.length).toBeLessThanOrEqual(maxMessages)
          const { windowStats } = result
          expect(windowStats).toEqual({
            included: result.messages.length,
            dropped: 2 * (names.length - result.sourceIds.length),
            foldedTools: result.messages.filter(
              (message) => message.role === 'assistant' && typeof message.content === 'string',
            ).length,
            hiddenSources: 0,
            estInput: result.tokens,
            toolBudget: toolTokens,
            budget,
          })
          expect(windowStats.included + windowStats.dropped + windowStats.foldedTools).toBe(
            1 + names.length * 2,
          )
          const callIds: string[] = []
          const resultIds: string[] = []
          const text: string[] = []
          for (const message of result.messages) {
            if (typeof message.content === 'string') {
              text.push(message.content)
              continue
            }
            if (message.role === 'tool') {
              resultIds.push(...message.content.map(({ toolCallId }) => toolCallId))
            } else {
              callIds.push(
                ...message.content.flatMap((part) =>
                  part.type === 'tool-call' ? [part.toolCallId] : [],
                ),
              )
            }
          }
          expect(text.join('')).not.toContain('删除此字段')
          expect(supportsTools || callIds.length === 0).toBe(true)
          expect(callIds).toEqual(resultIds)
          expect(callIds.every((id) => Number(id.slice(5)) >= names.length - 2)).toBe(true)
        },
      ),
    )
  })

  it('展示偏好只用剩余预算，不改变必需上下文、工具依据或当前指令', () => {
    for (const question of [
      '你好',
      '比较后仅需列出要点',
      '总结审批回执',
      '解释付款状态',
      '对比权限',
      '介绍一下，不要举例',
    ]) {
      expect(preferenceTopics(question)).toEqual([])
    }
    expect(preferenceTopics('总结主要内容')).toEqual(['checklist', 'summary'])
    const options = {
      instructions: '按本轮请求回答',
      current: makeAiUserContext('比较两种流程'),
      history: [makeAiUserContext('上轮限制')],
      followups: [{ ...makeAiUserContext('强制依据'), sourceIds: ['evidence'] }],
      maxInputTokens: 4000,
      contextWindowTokens: 8000,
      maxOutputTokens: 500,
      maxMessages: 5,
      toolTokens: 64,
      supportsTools: true,
    }
    const memory = '对比时优先使用表格'
    const base = buildModelContextWindow(options)!
    const extra = buildModelContextWindow({ ...options, memory })!
    expect(extra.messages).toHaveLength(base.messages.length + 1)
    expect(extra.sourceIds).toEqual(['evidence'])
    expect(extra.messages.slice(-2)).toEqual(base.messages.slice(-2))
    expect(extra.tokens - base.tokens).toBeGreaterThan(0)
    expect(extra.tokens - base.tokens).toBeLessThanOrEqual(800)
    expect(extra.windowStats.estInput).toBe(extra.tokens)
    expect(buildModelContextWindow({ ...options, memory, maxMessages: 3 })?.messages).toEqual(
      base.messages,
    )
    expect(
      buildModelContextWindow({
        ...options,
        memory,
        contextWindowTokens: base.tokens + options.maxOutputTokens,
      })?.messages,
    ).toEqual(base.messages)
    expect(buildModelContextWindow({ ...options, memory: '偏好'.repeat(800) })?.messages).toEqual(
      base.messages,
    )
  })

  it('过大的当前请求被拒绝且待审批数据不挤占窗口', () => {
    const options = {
      instructions: AI_TEXT_PROMPT,
      current: makeAiUserContext('追问'),
      history: [],
      contextWindowTokens: 1024,
      maxOutputTokens: 128,
      maxInputTokens: 2000,
      maxMessages: 16,
      toolTokens: 0,
      supportsTools: false,
    }
    const tooLarge = '超出预算'.repeat(800)
    expect(
      buildModelContextWindow({
        ...options,
        current: makeAiUserContext(tooLarge),
      }),
    ).toBeNull()
    const pending = Array.from({ length: 40 }, (_, i) => ({ id: i, content: tooLarge }))
    expect(estimateAiTokens(pending)).toBeGreaterThan(options.contextWindowTokens)
    expect(buildModelContextWindow(options)?.tokens).toBeGreaterThan(
      estimateAiTokens(AI_TEXT_PROMPT),
    )
    expect(buildModelContextWindow(options)?.messages).toEqual(options.current.messages)
    expect(
      buildModelContextWindow({
        ...options,
        instructions: AI_SYSTEM_PROMPT,
        supportsTools: true,
        toolTokens: 32,
      }),
    ).toBeNull()
  })
})

describe('AI 快照授权', () => {
  it('部门集合规范化，范围包含与可见部门集合的包含关系一致', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 4 }), (ids) => {
        expect(
          toScopeSnapshot({
            kind: 'DEPT_SET',
            departmentIds: [...ids, ...ids].reverse(),
            ownerId: 'owner',
          }),
        ).toEqual({ kind: 'DEPT_SET', departmentIds: [...ids].sort() })
        const department = ids[0]!
        const scopes: [AiScopeSnapshot, readonly string[]][] = [
          [{ kind: 'SELF' }, []],
          [{ kind: 'DEPT_SET', departmentIds: [] }, []],
          [{ kind: 'DEPT', departmentId: department }, [department]],
          [{ kind: 'DEPT', departmentId: ids[1]! }, [ids[1]!]],
          [{ kind: 'DEPT_SET', departmentIds: [department, department] }, [department]],
          [{ kind: 'DEPT_SET', departmentIds: ids }, ids],
          [{ kind: 'ALL' }, [...ids, '其他部门']],
        ]
        for (const [captured, capturedIds] of scopes) {
          expect(isScopeSubsumedBy(captured, captured)).toBe(true)
          for (const [current, currentIds] of scopes) {
            const contained = isScopeSubsumedBy(captured, current)
            expect(contained).toBe(capturedIds.every((id) => currentIds.includes(id)))
            const expansions = scopes.filter(
              ([expanded]) => contained && isScopeSubsumedBy(current, expanded),
            )
            expect(expansions.every(([expanded]) => isScopeSubsumedBy(captured, expanded))).toBe(
              true,
            )
          }
        }
      }),
    )
  })

  it('身份、部门、快照、权限、数据范围、外发与脱敏策略逐项校验', async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.uuid(), { minLength: 3, maxLength: 3 }),
        fc.jsonValue(),
        (ids, data) => {
          const [actorId, departmentId, other] = ids as [string, string, string]
          const existing = 'a'.repeat(64)
          const payload = { secret: data, rows: [{ secret: data, id: other }] }
          const projections = {
            cardArgs: [payload],
            cardResult: payload,
            modelArgs: { arg: payload },
            modelOutput: { output: payload },
          }
          const snapshot = {
            projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
            requiredReadPermissions: ['user:read', 'role:read'],
            redactFieldsHash: existing,
            egressPolicyId: 'policy',
            ...projections,
          }
          const input = {
            executionActorId: actorId,
            actorId,
            executionDepartmentId: departmentId,
            actorDepartmentId: departmentId,
            allowedPermissions: new Set<Permission>(['user:read', 'role:read']),
            currentScope: { kind: 'ALL' } as const,
            capturedScope: { kind: 'DEPT_SET' as const, departmentIds: [departmentId, other] },
            snapshot,
            currentRedactFieldsHash: existing,
            currentRedactFields: new Set(['secret']),
            currentEgressPolicyId: 'policy',
          }
          // 冻结值经过契约的 JSON 解码，断言也须使用契约认可的字段。
          expect(canAccessExecutionSnapshot(input)).toEqual({
            status: 'allowed',
            proseAllowed: true,
            ...z.record(z.string(), z.json()).parse(projections),
          })
          function denied(
            patch: Partial<Parameters<typeof canAccessExecutionSnapshot>[0]>,
            reason: string,
          ) {
            expect(canAccessExecutionSnapshot({ ...input, ...patch })).toEqual({
              status: 'denied',
              reason,
            })
          }
          denied({ actorId: other }, 'actor_or_department_changed')
          denied({ actorDepartmentId: null }, 'actor_or_department_changed')
          denied({ executionDepartmentId: null }, 'actor_or_department_changed')
          denied({ capturedScope: null }, 'missing_or_invalid_snapshot')
          denied(
            { capturedScope: { kind: 'DEPT', departmentId: 'invalid' } },
            'missing_or_invalid_snapshot',
          )
          denied({ snapshot: null }, 'missing_or_invalid_snapshot')
          denied(
            { snapshot: { ...snapshot, projectionVersion: 'v2' } },
            'missing_or_invalid_snapshot',
          )
          denied(
            { snapshot: { ...snapshot, requiredReadPermissions: [] } },
            'missing_or_invalid_snapshot',
          )
          denied({ allowedPermissions: new Set(['user:read']) }, 'permission_denied')
          denied({ allowedPermissions: new Set(['role:read']) }, 'permission_denied')
          denied({ currentEgressPolicyId: other }, 'egress_policy_changed')
          denied(
            { currentScope: { kind: 'DEPT_SET', departmentIds: [departmentId] } },
            'scope_shrunk',
          )
          denied(
            { capturedScope: { kind: 'ALL' }, currentScope: { kind: 'DEPT', departmentId } },
            'scope_shrunk',
          )
          const visible = { rows: [{ id: other }] }
          expect(
            canAccessExecutionSnapshot({ ...input, currentRedactFieldsHash: 'b'.repeat(64) }),
          ).toEqual({
            status: 'redacted_tightened',
            proseAllowed: false,
            cardArgs: [visible],
            cardResult: visible,
            modelArgs: { arg: visible },
            modelOutput: { output: visible },
          })
        },
      ),
    )
  })

  it('脱敏指纹输入可无歧义还原并独立于字段顺序', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string()), (keys) => {
        const normalized = canonicalRedactFieldsString(new Set(keys))
        expect(JSON.parse(normalized)).toEqual([...new Set(keys)].sort())
        expect(normalized).toBe(canonicalRedactFieldsString(new Set(keys.toReversed())))
      }),
    )
  })
})

describe('AI 数据投影与上下文', () => {
  it('递归剔除任意层级的禁用键，命中数等于被剪除的子树数', async () => {
    const key = fc.oneof(fc.string(), fc.constantFrom('secret', 'username', 'nested', '__proto__'))
    const json = fc.letrec<{ value: AiJson }>((tie) => ({
      value: fc.oneof(
        { depthSize: 'small' },
        fc.string(),
        fc.integer(),
        fc.constant(null),
        fc.boolean(),
        fc.array(tie('value'), { maxLength: 4 }),
        fc.dictionary(key, tie('value'), { maxKeys: 5 }),
      ),
    })).value
    await fc.assert(
      fc.property(json, fc.array(key), (child, extraKeys) => {
        const fields = new Set(['secret', 'username', ...extraKeys])
        const value = {
          rows: [child, { secret: { username: '已随父字段裁剪' } }],
          username: child,
        }
        let expectedHits = 0
        let root = true
        const expected = JSON.stringify(value, function (this: unknown, key, item: unknown) {
          if (!root && fields.has(key) && !Array.isArray(this)) {
            expectedHits++
            return undefined
          }
          root = false
          return item
        })
        const result = redactAiFieldsWithStats(value, fields)
        expect(result.value).toEqual(JSON.parse(expected))
        expect(result.hits).toBe(expectedHits)
        expect(redactAiFieldsWithStats(result.value, fields)).toEqual({
          value: result.value,
          hits: 0,
        })
      }),
    )
  })

  it('数组、分页结果和指标聚合分别保留对应的白名单字段', async () => {
    await fc.assert(
      fc.property(fc.string(), fc.integer({ min: 0 }), (username, count) => {
        const user = { id: 'user', username, password: '未知字段' }
        expect(projectModelFields([user], ['id', 'username'], new Set())).toEqual({
          value: [{ id: 'user', username }],
          hits: 0,
        })
        const metrics = {
          metric: 'users_by_role',
          range: '7d',
          countUnit: '每角色去重用户数',
          total: count,
          items: [{ key: 'r', label: username, count, code: 'admin', unknown: true }],
        }
        expect(
          registry.getReadTool('queryOrgMetrics')!.projectForModel(metrics, new Set(['label'])),
        ).toEqual({
          value: { ...metrics, items: [{ key: 'r', count, code: 'admin' }] },
          hits: 1,
        })
      }),
    )
  })

  it('运行时数据经授权、脱敏、限长与转义后计入当前提问的预算', async () => {
    await fc.assert(
      fc.property(
        fc.string({ maxLength: 100 }),
        fc.constantFrom(...registry.listPages()),
        fc.boolean(),
        (text, routePage, authorized) => {
          const marker = '<script></runtime_context>' + text
          const input = {
            nowIso: '时钟输入',
            timezone: 'Asia/Shanghai',
            actor: {
              id: 'actor',
              name: marker,
              username: marker,
              departmentId: null,
              departmentName: marker,
              roleCodes: [marker],
            },
            routePage,
            allowedPermissions: new Set<Permission>(authorized ? [routePage.permission] : []),
            redactFields: new Set(['name', 'roleCodes']),
          }
          const { block, bytes } = buildRuntimeContextData(input)
          expect(block.match(/</g)).toHaveLength(2)
          expect(bytes).toBe(new TextEncoder().encode(block).length)
          const [, json] = block.split('\n')
          expect(JSON.parse(json!)).toEqual({
            nowIso: input.nowIso,
            timezone: input.timezone,
            actor: { id: 'actor', username: marker, departmentName: marker, departmentId: null },
            ...(authorized && { route: { pathname: routePage.pathname, title: routePage.title } }),
          })
          const capped = buildRuntimeContextData({
            ...input,
            redactFields: new Set(),
            actor: {
              ...input.actor,
              name: '<'.repeat(4000),
              roleCodes: Array<string>(200).fill('<'.repeat(4000)),
            },
          })
          expect(capped.bytes).toBeLessThan(12000)
          const original = makeAiUserContext(text)
          const current = makeAiUserContext(text, block)
          expect(current.messages[0]?.content).toBe(text + '\n' + block)
          const options = {
            instructions: AI_SYSTEM_PROMPT,
            history: [],
            maxInputTokens: estimateAiTokens(original.messages[0]) + 24,
            contextWindowTokens: 32000,
            maxOutputTokens: 1000,
            toolTokens: 0,
            maxMessages: 4,
            supportsTools: true,
            hiddenSources: 3,
          }
          expect(
            buildModelContextWindow({ ...options, current: original })?.windowStats.hiddenSources,
          ).toBe(3)
          expect(buildModelContextWindow({ ...options, current })).toBeNull()
        },
      ),
    )
  })

  it('写卡仅支持结构化提案，三参数调用不附带旧版兼容提示', async () => {
    await fc.assert(
      fc.property(fc.uuid(), fc.uuid(), fc.string(), (id, conversationId, displayName) => {
        const execution = {
          id,
          conversationId,
          toolName: 'createWidget',
          approvalStatus: 'pending',
          executionStatus: 'pending',
          expiresAt: null,
          riskTier: 'write',
        } as const
        const card = currentToolCard(execution, {}, null)
        const proposal = {
          version: 1 as const,
          kind: 'create' as const,
          actionLabel: '创建部件',
          target: { resourceType: 'widget', parentResourceId: null, displayName },
          previewFields: [],
        }
        const changeSummary = '创建部件'
        expect(currentToolCard(execution, {}, null, { proposal, changeSummary })).toEqual({
          ...card,
          proposal,
          changeSummary,
        })
        expect(card).not.toHaveProperty('proposal')
        expect(card).not.toHaveProperty('changeSummary')
        expect(card).not.toHaveProperty('legacyPendingNotice')
      }),
    )
  })

  it('存储工具引用必须携带完整投影元数据，审计与回放拒绝裸引用和缺快照', () => {
    const executionId = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b50'
    const baseMessage = {
      id: '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b51',
      sequence: 1,
      role: 'assistant' as const,
      departmentId: null,
      sourceExecutionIds: [],
      searchText: '测试',
      modelId: 'default',
      finishReason: 'stop' as const,
      inputTokens: 1,
      outputTokens: 1,
      latencyMs: 1,
      traceId: 'trace-1',
      createdAt: Temporal.Instant.from('2026-12-06T00:00:00Z'),
    }
    for (const part of [
      { type: 'tool', executionId },
      { type: 'dynamic-tool', executionId },
    ]) {
      expect(messageExecutionIds({ ...baseMessage, parts: [part] })).toEqual([])
    }
    const plain = { ...baseMessage, parts: [{ type: 'text', text: '普通回复' }] }
    expect(replayMessage(plain, new Map()).cachePreview).toBe(true)
    expect(replayMessage({ ...plain, role: 'user' }, new Map()).cachePreview).toBe(true)
    for (const sourceExecutionIds of [null, [executionId]]) {
      expect(
        replayMessage({ ...plain, sourceExecutionIds }, new Map()).cachePreview,
      ).toBeUndefined()
    }
    const incompleteToolPart = {
      ...baseMessage,
      parts: [{ type: 'tool-queryUsers', executionId }],
    }
    expect(messageExecutionIds(incompleteToolPart)).toEqual([])
    expect(replayMessage(incompleteToolPart, new Map())).toMatchObject({
      content: { visibility: 'hidden', notice: '历史业务数据已隐藏' },
      toolCards: [{ visibility: 'hidden', notice: '历史业务数据已隐藏' }],
    })
    const validPart = {
      type: 'tool-queryUsers',
      executionId,
      requiredReadPermission: 'user:read',
      projectionVersion: AI_SNAPSHOT_PROJECTION_VERSION,
      projectionDigest: 'a'.repeat(64),
    }
    expect(messageExecutionIds({ ...baseMessage, parts: [validPart] })).toEqual([executionId])
    const indirect = '0195b4e2-7c4d-7b3a-8a1c-4f2d9e1a3b52'
    const trusted = {
      sourceMatches: true,
      requiresSourceProof: true,
      card: { visibility: 'hidden' as const, notice: '历史业务数据已隐藏' as const },
    }
    for (const [dependencies, revoked, visible] of [
      [[executionId, indirect], false, true],
      [[executionId, indirect], true, false],
      [[executionId], false, false],
      [[indirect], false, false],
      [[], false, false],
      [['not-a-source'], false, false],
    ] as const) {
      const decisions = new Map([
        [executionId, trusted],
        [indirect, { ...trusted, sourceMatches: !revoked }],
      ])
      const message = {
        ...baseMessage,
        sourceExecutionIds: [indirect],
        parts: [validPart, { type: 'text', text: '综合结论', dependencies: [...dependencies] }],
      }
      expect(replayMessage(message, decisions).content.visibility === 'visible').toBe(visible)
      expect(canShowAuditMessage(message, [], decisions, () => true)).toBe(visible)
    }
    const allowed = new Set<Permission>(['user:read'])
    expect(
      hasAuditReadPayloadScope(
        { riskTier: 'read', scopeSnapshot: null, snapshotJson: null },
        allowed,
        { kind: 'ALL' },
      ),
    ).toBe(false)
    expect(
      hasAuditProposalReadScope(
        {
          proposalJson: {
            version: 1,
            kind: 'create',
            actionLabel: '新建',
            target: { resourceType: 'notice', parentResourceId: null, displayName: 'x' },
            previewFields: [],
          },
          scopeSnapshot: { kind: 'ALL' },
          riskTier: 'write',
          snapshotJson: null,
        },
        allowed,
        { kind: 'ALL' },
        ['user:read'],
      ),
    ).toBe(false)
  })

  it('指标与导出任务需要各自完整的复合读权限', async () => {
    const permissions = ['user:read', 'department:read', 'role:read', 'audit:read'].filter(
      isPermission,
    )
    await fc.assert(
      fc.property(fc.subarray(permissions), (grants) => {
        const allowed = new Set(grants)
        const metrics = allowedOrgMetrics(allowed)
        const granted: readonly string[] = grants
        expect(metrics.includes('users_by_status')).toBe(allowed.has('user:read'))
        expect(metrics.includes('users_by_role')).toBe(
          allowed.has('user:read') && allowed.has('role:read'),
        )
        expect(metrics.includes('users_by_department')).toBe(
          allowed.has('user:read') && granted.includes('department:read'),
        )
        expect(metrics.includes('audit_by_action')).toBe(allowed.has('audit:read'))
      }),
    )
    const installed = Object.hasOwn(adminContract, 'exports')
    expect(Boolean(registry.getWriteTool('createExportJob'))).toBe(installed)
    // 未安装时无法解析读权，不能把缺少工具当成不需要任何读权限。
    expect(registry.writeToolReadPermissions('createExportJob', { jobType: 'audit_logs' })).toEqual(
      installed ? ['export:read', 'audit:read'] : null,
    )
    expect(registry.writeToolReadPermissions('setUserStatus')).toEqual(['user:read'])
  })
})

describe('AI 边界诊断', () => {
  it('全部分类仅暴露受控诊断，异常字段中携带的敏感串不会出站', async () => {
    await fc.assert(
      fc.property(
        fc.uuid(),
        fc.constantFrom('provider' as const, 'tool' as const, 'prepare' as const),
        (secret, stage) => {
          const cases: [Record<string, unknown>, string][] = [
            [{ name: 'AbortError' }, 'AI_ABORTED'],
            [{ name: 'TimeoutError' }, 'AI_TIMEOUT'],
            [{ status: 401 }, 'AI_PROVIDER_AUTH'],
            [{ statusCode: 403 }, 'AI_PROVIDER_AUTH'],
            [{ status: 429 }, 'AI_PROVIDER_RATE_LIMITED'],
            [{ status: 422 }, 'AI_PROVIDER_BAD_REQUEST'],
            [{ statusCode: 502 }, 'AI_PROVIDER_UPSTREAM'],
            [{ code: 'ECONNRESET' }, 'AI_PROVIDER_NETWORK'],
            [{ cause: { code: 'ENOTFOUND', message: secret } }, 'AI_PROVIDER_NETWORK'],
            [
              { name: 'AI_RetryError', lastError: { statusCode: 503, responseBody: secret } },
              'AI_PROVIDER_UPSTREAM',
            ],
            [{ name: 'ZodError' }, 'AI_INVALID_INPUT'],
            [{ _tag: secret, code: 'FORBIDDEN' }, 'FORBIDDEN'],
            [{ name: secret, code: secret, _tag: secret }, 'AI_INTERNAL_ERROR'],
          ]
          for (const [fields, code] of cases) {
            const err = Object.assign(new Error(secret), {
              headers: { authorization: secret },
              responseBody: secret,
              ...fields,
            })
            const diagnostic = classifyAiBoundaryError(err, stage)
            expect(diagnostic).toMatchObject({ stage, errorCode: code })
            expect(JSON.stringify(diagnostic)).not.toContain(secret)
          }
        },
      ),
    )
  })
})

it('工具并发先领后用，重复结算不退两次，截止或用尽时不再申请', () => {
  let now = 0
  const turn = createTurnBudget(6000, 1, () => now)
  const first = turn.reserve(false)!
  expect(first.budget).toMatchObject({ deadlineMs: 5000, rounds: 3, maxCostCny: '0' })
  expect(turn.reserve(false)).toBeUndefined()
  const meter = { candidates: 40, rounds: 1, bytes: 1000 }
  first.settle(meter)
  first.settle(meter)
  now = 5900
  const second = turn.reserve(false)!
  expect(second.budget).toMatchObject({ deadlineMs: 100, rounds: 2 })
  expect(turn.usage).toMatchObject(meter)
  expect(Array.from({ length: 5 }, () => turn.takeTool())).toEqual([true, true, true, true, false])
  now = 6000
  second.settle(meter)
  expect(turn.reserve(true)).toBeUndefined()
  expect(turn.remainingMs()).toBe(0)
})

it('重查列表只保留最新相同投影，窗口紧张时先保留目标和未明回执', () => {
  const current = makeAiUserContext('查回执')
  const restriction = makeAiUserContext('目标未变，保存未明，不可重复提交')
  const list = (id: string) => aiToolContext('queryUsers', id, {}, { items: [{ id: 'u' }] }, id)
  const options = {
    instructions: '保留原任务条件',
    current,
    history: [restriction, list('first'), list('second')],
    maxMessages: 6,
    maxInputTokens: 4000,
    contextWindowTokens: 5000,
    maxOutputTokens: 256,
    toolTokens: 50,
    supportsTools: true,
  }
  expect(buildModelContextWindow(options)?.sourceIds).toEqual(['second'])
  expect(buildModelContextWindow({ ...options, maxMessages: 3 })?.messages).toEqual([
    ...restriction.messages,
    ...current.messages,
  ])
})
