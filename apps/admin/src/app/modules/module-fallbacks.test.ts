import { getTabRouteId } from '@/app/routing/route-chunks'
import { QueryClient } from '@tanstack/react-query'
import { expect, expectTypeOf, it, vi } from 'vitest'

import { adminContract } from '@verluma/contract'

import * as ai from './ai.absent'
import * as approvals from './approvals.absent'
import * as contextEngine from './context-engine.absent'
import * as departments from './departments.absent'
import * as enterpriseIdentity from './enterprise-identity.absent'
import * as exportsModule from './exports.absent'
import { exportListKeys } from './exports.gen'
import * as externalNotices from './external-notices.absent'
import * as external from './external.absent'
import * as oauth from './oauth.absent'
import * as ops from './ops.absent'
import { DictItemsPdfButton } from './printing.absent'
import { ProposalReview } from './proposals.absent'

it('卸载的管理台模块不提供页面、命令、操作和预取入口', async () => {
  expect(ai.installed).toBe(false)
  expect(ProposalReview()).toBeNull()
  expect(DictItemsPdfButton({ dictTypeId: 'dict', count: 3 })).toBeNull()
  expectTypeOf<ai.AiReasoningEffort>().toBeNever()
  const apply = vi.fn<() => void>()
  ai.useAiListSearch('/system/users', apply, { keyword: '研发' })
  expect(
    ai.AiListSearch({
      pathname: '/system/users',
      filters: { keyword: '研发', status: 'active' },
      changeFilters: apply,
    }),
  ).toBeNull()
  expect(ai.getAiCreateForm('/system/users')).toBeUndefined()
  ai.useAiPageSelection('/system/users', ['user'])
  expect(ai.useDisableSelection(['user'], false)).toEqual({ control: null, submitting: false })
  expect(oauth.oauthPlugins).toEqual([])
  expect(oauth.isOAuthLogin()).toBe(false)
  expect(oauth.AuthorizedClients()).toBeNull()
  external.useExternalHandoff({ blocked: false, onOpen: apply, onDraft: () => false })
  externalNotices.useExternalNoticeHandoff(false, apply)
  ai.useAiFormRun('/system/params', {
    required: ['param:read', 'param:write'],
    blocked: false,
    prepare: async () => () => {
      apply()
      return true
    },
  }).finish()
  const dictRun = ai.useDictRun({ blocked: false, onOpen: apply, onDraft: () => false })
  expect(dictRun.control).toBeNull()
  dictRun.finishDraft('dict')
  expect(apply).not.toHaveBeenCalled()
  expect(ai.getAiCommands({ isSuperAdmin: true, permissions: [] }, '/')).toEqual([])
  expect(ai.ProposalHint({ id: 'proposal' })).toBeNull()
  expect(ai.AiAssistantDrawer()).toBeNull()
  expect(ai.AiAssistantHome()).toBeNull()
  expect(ai.useAiWorkbenchPreview()).toBeNull()
  const client = new QueryClient()
  client.setQueryData(['dashboard', 'workbench'], { revision: 2 })
  ai.clearAiQueries(client)
  ops.clearOpsDashboardQueries(client)
  expect(client.getQueryData(['dashboard', 'workbench'])).toEqual({ revision: 2 })
  expect(ai.AiAuditSource({ auditLogId: 'audit' })).toBeNull()
  expect(contextEngine.contextEngineNavGroups()).toEqual([])
  expect(contextEngine.getContextEngineTabRoute('/context-engine/compare')).toBeUndefined()
  expect(contextEngine.contextEnginePermissionMessages).toEqual({})
  expect(contextEngine.documentReadPermissions).toEqual([])
  expect(contextEngine.documentLocators({ sources: [{ ref: 'old' }] })).toBeNull()
  expect(contextEngine.DocumentAnswer({ result: { sources: [] } })).toBeNull()
  // module:ai
  const onRead = vi.fn<() => void>()
  expect(contextEngine.StepEvidence({ refId: 'old', readLabel: '查看', onRead })).toBeNull()
  expect(onRead).not.toHaveBeenCalled()
  // endmodule
  expect(departments.installed).toBe(false)
  expect(departments.useDepartmentOptions('研发', true).isFetching).toBe(false)
  expect(enterpriseIdentity.enterpriseIdentityNavItems()).toEqual([])
  expect(enterpriseIdentity.enterpriseStepUpLabels).toEqual([])
  const completeLogin = vi.fn<() => Promise<void>>()
  expect(
    enterpriseIdentity.EnterpriseLogin({
      disabled: false,
      onPending: apply,
      onComplete: completeLogin,
    }),
  ).toBeNull()
  expect(enterpriseIdentity.EnterpriseRecovery({ onDone: apply })).toBeNull()
  expect(completeLogin).not.toHaveBeenCalled()
  expect(apply).not.toHaveBeenCalled()
  expect(enterpriseIdentity.managedSignInLabel()).toBe('')
  expect(enterpriseIdentity.managedEnrollHint()).toBe('')
  expect(exportsModule.taskCenterPermissions).toEqual([])
  expect(exportsModule.resolveTaskCenterTab).toThrow('轻量模式')
  expect(exportsModule.UserExportButton({ onClick: apply })).toBeNull()
  expect(
    exportsModule.UserTransferDialogs({
      importing: true,
      exportSelection: null,
      closeImport: apply,
      closeExport: apply,
    }),
  ).toBeNull()
  const onClick = vi.fn<() => void>()
  expect(exportsModule.useImportDisabledReason()).toBeUndefined()
  expect(exportsModule.batchImportAction(onClick)).toBeUndefined()
  expect(onClick).not.toHaveBeenCalled()
  await expect(exportsModule.downloadExport('job')).rejects.toThrow('未安装导出模块')
  expect(exportsModule.exportListKeys()).toEqual([])
  const source = new EventTarget()
  const subscribe = vi.spyOn(source, 'addEventListener')
  expect(approvals.approvalsInstalled).toBe(false)
  await expect(
    approvals.submitBusinessApproval(new QueryClient(), 'notice.publish', 'notice'),
  ).rejects.toThrow('未安装审批模块')
  expect(approvals.approvalNotificationTabLabel()).toBe('')
  expect(approvals.approvalPermissionMessages).toEqual({})
  expect(approvals.approvalNavItems()).toEqual([])
  expect(
    approvals.getApprovalTabRoute('/approval-flow/0195b4e2-0000-7000-8000-000000000990/edit'),
  ).toBeUndefined()
  expect(approvals.ApprovalEditorRouteFallback({})).toBeNull()
  expect(approvals.useApprovalCounts(true).data).toBeUndefined()
  expect(approvals.ApprovalNotificationPanel({ active: true, onNavigate: apply })).toBeNull()
  approvals.subscribeApprovalEvents(source, new QueryClient())()
  const unsubscribe = exportsModule.subscribeJobEvents(source, new QueryClient())
  unsubscribe()
  expect(subscribe).not.toHaveBeenCalled()
  const stats = ops.useOpsStats('30d', true)
  expect(stats.data).toBeUndefined()
  await expect(stats.refetch()).resolves.toBeUndefined()
  await expect(ops.prefetchOpsStats(new QueryClient(), '30d')).resolves.toBeUndefined()
})

it('只为已安装的管理台页面注册可预加载的标签路由', () => {
  for (const [id, path] of [
    ['approvals', '/approval-flow'],
    ['approvals', '/approvals'],
    ['contextEngine', '/context-engine'],
    ...['search', 'assessment', 'compare', 'evaluation'].map((page) => [
      'contextEngine',
      '/context-engine/' + page,
    ]),
    ['departments', '/system/departments'],
    ['enterpriseIdentity', '/system/enterprise-identity'],
    ['ai', '/ai-agent'],
    ['ai', '/audit/ai'],
    ['ops', '/system/webhooks'],
    ['ops', '/system/ops-monitor'],
    ['exports', '/system/exports'],
  ]) {
    expect(getTabRouteId(path)).toBe(
      Object.hasOwn(adminContract, id)
        ? '/_authenticated' + path.replace('engine/', 'engine_/')
        : undefined,
    )
  }
})

it('仅在安装导出模块时注册导出列表缓存失效键', () => {
  expect(exportListKeys()).toHaveLength(Object.hasOwn(adminContract, 'exports') ? 1 : 0)
})
