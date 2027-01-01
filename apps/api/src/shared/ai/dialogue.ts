import type { AiCapabilityRegistryShape } from '#shared/ai/capabilities'
import type { Permission, ProposedChange } from '@verluma/contract'

// 仅接管完整的菜单请求。带范围、排除项、引语或其他目标的问题继续走普通对话。
export function directoryRequest(intent: string) {
  const question = intent
    .normalize('NFKC')
    .trim()
    .replace(/[。?!！]+$/u, '')
    .trim()
  if (
    /^(?:请问|请|告诉我|你好,?\s*)?(?:有哪些业务我可以询问的|(?:我)?(?:能|可以)(?:问|询问|咨询)(?:你)?(?:哪些|什么)(?:问题|业务|内容)?|你(?:能|可以)(?:帮我)?做什么|有哪些(?:可问的)?业务|可问业务|what can (?:i ask(?: you)?|you do))呀?$/iu.test(
      question,
    )
  ) {
    return 'business'
  }
  if (
    /^(?:请问|请|帮我)?(?:有什么建议吗[,?\s]*)?(?:(?:看看|查看|浏览|列出|打开)?(?:知识库|文档|资料)(?:里(?:面)?|中)?(?:目录|有(?:哪些|什么)(?:内容|资料|文档|手册)?|都有哪些)(?:吗|呢)?|(?:show|list|browse) (?:the )?(?:knowledge base|document catalog)|what(?:'s| is) in the knowledge base)$/iu.test(
      question,
    )
  ) {
    return 'catalog'
  }
}

type Example = readonly [string, string]
const examples: readonly Example[] = [
  ['queryUsers', '用户管理 · 有多少个启用的账号？'],
  ['queryNotices', '通知公告 · 最近发布了哪些公告？'],
  ['queryDocuments', '知识库 · 帮我找一下差旅报销的例外条件。'],
  ['queryRoles', '角色权限 · 有哪些启用的角色？'],
  ['queryDepartments', '部门 · 查一下研发部门。'],
  ['queryDictTypes', '数据字典 · 列出启用的字典类型。'],
  ['queryParams', '系统参数 · 查询可见的参数。'],
  ['queryAuditLogs', '审计 · 最近有哪些操作记录？'],
  ['getExportStatus', '导出 · 帮我核对这次导出的进度。'],
  ['queryOpsStatus', '运维 · 当前服务运行情况如何？'],
  ['queryDashboardStats', '概览 · 查看工作台统计。'],
  ['getUserDetail', '用户详情 · 查询指定账号的资料。'],
  ['getNoticeStatus', '公告状态 · 这条公告发布了吗？'],
]

export function businessDirectory(
  registry: AiCapabilityRegistryShape,
  allowed: ReadonlySet<Permission>,
  tools: readonly { name: string }[],
  proposals: readonly ProposedChange['kind'][],
  supportsTools: boolean,
  allowChanges: boolean,
) {
  const available = new Set(tools.map(({ name }) => name))
  const lines = ['**可拟稿** · 帮我写一段会议通知，时间和地点先留空。']
  if (supportsTools) {
    const changes: readonly Example[] = [
      ['createNoticeDraft', '请创建一份公告草稿，提交给我确认。'],
      ['updateSystemParam', '申请修改指定的系统参数。'],
      ['upsertDictItem', '给指定字典添加一个选项。'],
      ['setUserStatus', '申请停用指定的账号。'],
    ]
    const change =
      allowChanges &&
      changes.find(([name]) => {
        const tool = registry.getWriteTool(name)
        return (
          tool &&
          available.has(name) &&
          allowed.has(tool.readPermission) &&
          registry.writeToolReadPermissions(name)?.every((permission) => allowed.has(permission))
        )
      })
    const proposed = proposals[0]
    if (change) {
      lines.push('**可申请变更** · ' + change[1])
    } else if (allowChanges && available.has('proposeChange') && proposed) {
      const examplesByKind = {
        notice: '帮我修改指定公告草稿的标题。',
        item: '给指定字典新增一个选项。',
        export: '请导出启用字典 CSV。',
        disable: '申请停用指定的账号。',
      }
      lines.push('**可申请变更** · ' + examplesByKind[proposed])
    }
    const reads = examples.filter(([name]) => available.has(name)).slice(0, 5 - lines.length)
    lines.unshift(...reads.map(([, example]) => '**可查询** · ' + example))
  } else if (available.has('browseDocuments')) {
    lines.unshift('**可查询** · 知识库里有哪些文档？')
  }
  if (lines.length < 3) {
    lines.push('**可拟稿** · 把这段工作记录整理成周报。')
  }
  if (lines.length < 3) {
    lines.push('**可拟稿** · 帮我列一份会议议程。')
  }
  return '你可以这样问我：\n\n' + lines.join('\n\n')
}

export const exportAdvice =
  '导出失败的常见原因包括筛选范围过大、审批未通过或文件生成中断。可以先查看导出任务的状态和错误提示。'
