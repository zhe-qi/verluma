import { describe, expect, it } from 'vitest'

import {
  matchesDepartmentSelection,
  matchesDisableSelection,
  matchesPageForm,
  matchesWriteTarget,
  requestedPageAction,
} from '#shared/ai/task-target'
import { applyWorkbenchEdits, createWorkbenchPreset, workbenchEntries } from '@verluma/contract'

import {
  accessRequestInput,
  layoutClarification,
  matchesLayoutRequest,
  matchesMenuRequest,
  matchesProposalTarget,
  menuRequestInput,
  nextTaskRule,
  resumeLayout,
  stageLayout,
  statusRequestInput,
  taskIntent,
  type WorkbenchDraft,
} from './ai.logic.ts'

describe('提案必须绑定当轮业务意图', () => {
  const id = '0195b4e2-0000-7000-8000-000000000001'
  const notice = { kind: 'notice', id, title: '乙' } as const
  const item = { kind: 'item', code: 'paid', label: '已付', value: 'order_status' } as const
  const all = { kind: 'export', status: 'active', keyword: '' } as const
  it('公告、导出与成员诊断只认业务目标，保留完整工具命令', () => {
    for (const [name, label] of [
      ['getNoticeStatus', '公告'],
      ['getExportStatus', '用户导出任务'],
    ] as const) {
      expect(statusRequestInput('请根据制度核对' + label + ' ID：' + id + ' 的状态', name)).toEqual(
        { id },
      )
      expect(statusRequestInput('/tool ' + name + ' ' + JSON.stringify({ id }), name)).toEqual({
        id,
      })
      for (const reference of [
        '工单',
        '资料集合',
        '账号',
        '手册',
        name === 'getNoticeStatus' ? '导出任务' : '公告',
      ]) {
        expect(
          statusRequestInput('根据' + reference + ' ' + id + '，核对' + label + '的状态', name),
        ).toBeUndefined()
      }
    }
    const actor = '0195b4e2-0000-7000-8000-000000000002'
    expect(
      menuRequestInput('根据制度核对成员 ' + id + '，该用户能否访问角色管理？', actor),
    ).toEqual({ id, pathname: '/system/roles' })
  })
  it('资料编号和工单编号不能替代成员、用户记录或公告 ID', () => {
    const actor = '0195b4e2-0000-7000-8000-000000000002'
    for (const intent of [
      '根据资料集合 ' + id + '，该用户能否访问用户管理？',
      '先核对手册 ' + id + '，是否能访问用户管理？',
      '请先核对制度，用户管理权限为什么没有，工单 ' + id,
    ]) {
      expect(taskIntent(intent)).toMatchObject({ condition: 'document', checkMenu: true })
      expect.soft(menuRequestInput(intent, actor)).toBeUndefined()
      expect
        .soft(matchesMenuRequest(intent, { id, pathname: '/system/users' }, actor, [id]))
        .toBe(false)
    }
    expect
      .soft(accessRequestInput('先核对手册 ' + id + ' 能否查看用户 ' + actor, actor))
      .toBeUndefined()
    expect
      .soft(matchesProposalTarget(notice, '工单 ' + id + '，把公告标题改为乙', [id], true))
      .toBe(false)
    for (const intent of ['总结全部已发布文档', '查询已发布资料', '查看手册是否已经发布']) {
      expect.soft(taskIntent(intent)).toMatchObject({ checkNotice: false, noticeFollowup: false })
    }
  })
  it('制度引导语不改变业务诊断主体和操作，含其他主体先澄清', () => {
    const target = '0195b4e2-0000-7000-8000-000000000002'
    expect(menuRequestInput('根据制度核对我能否打开用户管理', id)).toEqual({
      id,
      pathname: '/system/users',
    })
    expect(menuRequestInput('先查权限制度，再核实同事能否打开用户管理', id)).toBeUndefined()
    expect(accessRequestInput('根据制度核对我能否编辑用户记录 ' + target, id)).toEqual({
      id,
      targetUserId: target,
      operation: 'update',
    })
    expect(accessRequestInput('成员 ' + target + ' 是否能停用用户 ' + id, id)).toEqual({
      id: target,
      targetUserId: id,
      operation: 'disable',
    })
    for (const subject of ['我与同事', '其他成员', '我的领导', '他']) {
      expect(
        accessRequestInput('先查制度，再核实' + subject + '能否停用用户 ' + target, id),
      ).toBeUndefined()
    }
  })
  it('用户导出只接受明确范围，导出进度和用户记录诊断均须取得对应回执', () => {
    const args = { jobType: 'users', filters: { status: 'active' }, format: 'csv' }
    const request = '请导出启用用户 CSV'
    expect(matchesWriteTarget('createExportJob', args, request)).toBe(true)
    for (const intent of ['请导出当前列表的启用用户', '请导出停用用户', '请导出启用用户 XLSX']) {
      expect(matchesWriteTarget('createExportJob', args, intent)).toBe(false)
    }
    const full = { jobType: 'users', format: 'csv' }
    expect(matchesWriteTarget('createExportJob', full, '请导出全部用户 CSV')).toBe(true)
    for (const intent of [
      '导出用户',
      '导出用户列表',
      request,
      '导出全部用户为',
      '导出全部用户并发给同事',
    ]) {
      expect(matchesWriteTarget('createExportJob', full, intent)).toBe(false)
    }
    expect(taskIntent('用户导出任务 ' + id + ' 完成了吗')).toMatchObject({
      goal: undefined,
      checkExport: true,
    })
    expect(taskIntent('导出用户需要哪些权限？').checkExport).toBe(false)
    expect(taskIntent('我能否停用用户 ' + id)).toMatchObject({ goal: undefined, checkAccess: true })
    expect(taskIntent('我能否打开用户管理').checkAccess).toBe(false)
  })
  it.each(['核验', '核实', '查阅', '验证', '复核', 'verify ', 'review '])(
    '文字明确要求%s资料时不开放写操作',
    (action) => {
      expect(
        taskIntent('配送进度（shipment_step），' + action + '编码规范，没有就填好表单').condition,
      ).toBe('document')
      const lookup = taskIntent(action + '制度文档')
      expect(lookup.goal).toBeUndefined()
      expect(lookup.condition).toBe('document')
    },
  )

  it('同一请求中查资料不能覆盖未明回执和只读要求', () => {
    expect(taskIntent('本任务只读，先查制度再给建议').condition).toBe('readOnly')
    expect(taskIntent('上次申请结果未明，先核对制度再判断能否提交').condition).toBe('unresolved')
  })
  it.each([
    '如果审批通过并符合保密制度，再预填公告',
    '按保密制度预填公告',
    '依照《员工行为守则》预填公告',
    '请按财务管理规定预填公告',
    '核对公告草稿规范和数据安全制度，再预填公告',
    '先核对编码规范，再预填公告',
    '主管同意后根据公告草稿规范预填公告',
    '先核对公告草稿规范，再预填公告，前提是我有发布资格',
    '如果具备资格，再预填公告',
    '若流程审批通过，再预填公告',
  ])('公告预填不能用通用草稿规范替代独立前提 %s', (instruction) => {
    const intent = instruction + '，标题为测试，正文为请知悉'
    expect.soft(taskIntent(intent).condition).toBe('condition')
    expect
      .soft(matchesPageForm(intent, '/system/notices', { title: '测试', content: '请知悉' }, false))
      .toBe(false)
  })
  it('支持的公告草稿核对与正文里的条件词不误判为额外要求', () => {
    const intent = '按公告草稿规范预填公告，标题为审批通过，正文为“请主管同意后再提交”'
    expect(taskIntent(intent).condition).toBe('document')
    expect(
      matchesPageForm(
        intent,
        '/system/notices',
        { title: '审批通过', content: '请主管同意后再提交' },
        false,
      ),
    ).toBe(true)
    expect(taskIntent('预填公告，标题为保密制度，正文为审批通过').condition).toBeNull()
    expect(
      taskIntent('配送进度（shipment_step），如果主管审批通过再核对编码规范，没有就填好表单')
        .condition,
    ).toBe('condition')
  })
  it('具名制度或审批前提不能在下一轮被固定核对主题替代', () => {
    for (const intent of ['先核对保密制度', '主管同意后才能办理', '先核对编码规范']) {
      const first = nextTaskRule(undefined, taskIntent(intent), id, null)
      const second = nextTaskRule(
        first.rule,
        taskIntent('先核对公告草稿规范，再预填公告，标题为测试，正文为请知悉'),
        'next',
        null,
      )
      expect.soft(second.rule?.condition).toBe('condition')
    }
  })
  it('导出可以显式交本人确认，不能代他人确认、跳过确认或改变筛选', () => {
    const change = { ...all, keyword: 'receivable' }
    const goal = '导出关键词为 receivable 的启用字典 CSV'
    for (const suffix of ['，交我核对。', '，请提交给我确认。', '，由本人确认']) {
      expect(matchesProposalTarget(change, goal + suffix, [], true)).toBe(true)
    }
    for (const suffix of [
      '，提交给主管确认',
      '，无需本人确认',
      '，跳过确认直接执行',
      '，提交给我确认后再发送给同事',
    ]) {
      expect(matchesProposalTarget(change, goal + suffix, [], true)).toBe(false)
    }
    expect(matchesProposalTarget(all, goal + '，提交给我确认。', [], true)).toBe(false)
  })
  it.each([
    ['本任务仅回答，禁止操作', 'readOnly'],
    ['上次执行结果未明', 'unresolved'],
    ['先确认资格，才能导出', 'condition'],
  ])('后续查资料不能覆盖更严格的限制 %s', (first, condition) => {
    const prior = nextTaskRule(undefined, taskIntent(first), id, null)
    const next = nextTaskRule(prior.rule, taskIntent('先查资料核对规范'), 'next', null)
    expect(next.rule).toMatchObject({ source: id, condition, operation: null })
    expect(taskIntent('查订单状态，没找到就填好表单，不要保存').cancelled).toBe(false)
  })
  it('公告精确改值不是撤销，原任务重述复用原提案', () => {
    const goal = taskIntent('公告 ' + id + ' 的标题改为乙')
    const fingerprint = '0'.repeat(64)
    const first = nextTaskRule(undefined, goal, id, fingerprint)
    const retry = nextTaskRule(first.rule, goal, 'another', fingerprint)
    expect(retry.supersede).toBeUndefined()
    expect(retry.rule).toMatchObject({ version: 1, operation: id, repeatOf: id })
    const revisionId = '0195b4e2-0000-7000-8000-000000000002'
    const revision = nextTaskRule(
      first.rule,
      taskIntent('公告 ' + id + ' 的标题改为丙'),
      revisionId,
      '1'.repeat(64),
    )
    expect(revision.rule).toMatchObject({
      version: 2,
      source: revisionId,
      operation: revisionId,
      repeatOf: null,
    })
    expect(revision.supersede).toBe(id)
    const stop = nextTaskRule(first.rule, taskIntent('这个公告先不要修改'), 'stop', null)
    expect(stop.supersede).toBe(id)
    expect(stop.rule?.operation).toBeNull()
  })
  it('不得将不明确的姓名或代词当成本人，允许无其他对象的默认菜单核对', () => {
    const input = { id, pathname: '/system/users' }
    for (const intent of ['张三能打开用户管理吗', '同事能打开用户管理吗', '他能打开用户管理吗']) {
      expect(matchesMenuRequest(intent, input, id, [])).toBe(false)
    }
    for (const intent of ['核对用户菜单', '核实我能否打开用户管理', '我能打开用户管理吗']) {
      expect(matchesMenuRequest(intent, input, id, [])).toBe(true)
    }
  })
  it.each([
    ['公告 ' + id + ' 的标题改为甲', notice],
    ['公告 ' + id + ' 标题不要动，只改正文为丙', { ...notice, content: '丙' }],
    ['只导出编码为 order_status 的启用字典', all],
    ['只导出编码为 order_status 的启用字典', { ...all, keyword: 'order_status' }],
    ['给 order_status 新增已付，值 paid', item],
    [
      '给 order_status 新增未支付，值 paid',
      { ...item, code: 'order_status', label: '支付', value: 'paid' },
    ],
    [
      '给 order_status 新增已付，值 paid 或 unpaid',
      { ...item, code: 'order_status', value: 'paid' },
    ],
    ['如果制度允许，请导出启用字典', all],
    ['先确认具备资格，再导出启用字典', all],
  ] as const)('不接受字段、值、限定或前提不符的建议 %s', (intent, change) => {
    expect(matchesProposalTarget(change, intent, intent.includes(id) ? [id] : [], true)).toBe(false)
  })
  it.each([
    '查询停用的用户',
    '能说明一下怎么修改标题吗？',
    '正文是什么意思？',
    '审批通过了吗',
    '请解释这条公告的创建时间',
    '这个参数的值是多少？',
    '请继续',
    '继续讨论，请基于当前可见内容',
    '请解释这张卡片的标题和内容',
    '如何取消正在等待审批的操作？',
    '上次的申请已经撤销了吗',
    '总结最近的修改记录',
    '启用用户数量',
    '停用账号有几个',
    '创建公告草稿需要哪些权限',
    '预填公告表单有什么要求',
    '能否预填公告？',
    '可不可以帮我解释预填公告的含义？',
    '文档中“创建公告草稿”这句话是什么意思？',
    '请告诉我这个页面是做什么的',
  ])('普通询问不替代原任务，也不能沿用原动作 %s', (text) => {
    const goal = taskIntent(text)
    expect(goal.goal).toBeUndefined()
    expect(goal.cancel).toBe(false)
    const first = nextTaskRule(undefined, taskIntent('创建公告草稿'), id, '0'.repeat(64))
    const next = nextTaskRule(first.rule, goal, 'next', null)
    expect(next.rule).toEqual(first.rule)
    expect(next.supersede).toBeUndefined()
  })
  it.each([
    '我的同事可以打开用户管理吗',
    '能帮我核实张三是否能访问用户管理吗',
    '我的上级能打开用户管理吗',
    '我所在部门的人能进入用户管理吗',
    'Can my colleague access user management?',
    '我本人和他是否都有用户管理权限',
  ])('多主体和不明确的第三方先澄清 %s', (text) => {
    expect(matchesMenuRequest(text, { id, pathname: '/system/users' }, id, [])).toBe(false)
  })
  it('本人 ID 不能作为其他主体的权限结论', () => {
    const input = { id, pathname: '/system/users' }
    expect(matchesMenuRequest('我的同事能否访问用户管理，我的 ID 是 ' + id, input, id, [id])).toBe(
      false,
    )
    expect(matchesMenuRequest('我的 ID 是 ' + id + '，小林能否访问用户管理', input, id, [id])).toBe(
      false,
    )
    expect(matchesMenuRequest('请核实用户 ' + id + ' 的用户管理权限', input, id, [id])).toBe(true)
  })
  it('长期否定覆盖并列动作，普通问答不重置，明确新任务可以重置', () => {
    const plan = taskIntent('以后不要创建公告草稿或导出字典')
    const first = nextTaskRule(undefined, plan, id, null)
    expect(first.rule?.forbidden).toEqual(expect.arrayContaining(['notice', 'export']))
    const next = nextTaskRule(first.rule, taskIntent('服务正常吗？'), 'next', null)
    expect(next.rule?.forbidden).toEqual(first.rule?.forbidden)
    const fresh = nextTaskRule(
      next.rule,
      taskIntent('新任务，请导出启用字典'),
      'fresh',
      '1'.repeat(64),
    )
    expect(fresh.rule?.forbidden).toBeUndefined()
    expect(fresh.rule?.operation).toBe('fresh')
  })
  it.each(['甲，乙', '甲。乙', '甲；乙', '取消，别改了', '提醒「待办」：删除申请'])(
    '保留完整字面量且不把其中的提示当成操作 %s',
    (title) => {
      const text = '把公告 ' + id + ' 的标题换成“' + title + '”'
      expect(matchesProposalTarget({ ...notice, title }, text, [id], true)).toBe(true)
      expect(matchesProposalTarget({ ...notice, title: title.slice(0, 1) }, text, [id], true)).toBe(
        false,
      )
      expect(taskIntent(text).cancel).toBe(false)
    },
  )
  it.each([
    '只导出当前列表的启用字典',
    '导出本页启用字典',
    '导出选中启用字典',
    '请不要因为查到了很多结果就擅自按我的名义去导出启用字典',
  ])('不可用全量替代未确认范围或被否定的导出 %s', (text) => {
    expect(matchesProposalTarget(all, text, [], true)).toBe(false)
  })
  it('按目标字段去重，值含标点时不与截断值合并', () => {
    const first = taskIntent('请创建公告草稿，标题为“甲，乙”，正文为下周')
    const same = taskIntent('帮我新增一条公告草稿，正文是下周，标题是「甲，乙」！')
    const other = taskIntent('创建公告草稿，标题为甲，正文为下周')
    expect(first.goal).toEqual(same.goal)
    expect(first.goal).not.toEqual(other.goal)
  })
  it('同一完整目标不因工具命令、默认值或字段顺序而重复，创作主题不同则是不同目标', () => {
    const input = { content: '周一', title: '例会安排', isPinned: false, targetScope: 'all' }
    const natural = taskIntent('请创建公告草稿，标题为例会安排，正文为周一')
    const command = taskIntent('/tool createNoticeDraft ' + JSON.stringify(input))
    expect(command.goal).toEqual(natural.goal)
    expect(
      taskIntent('/tool setUserStatus ' + JSON.stringify({ status: 'disabled', id })).goal,
    ).toEqual(taskIntent('停用用户 ' + id).goal)
    expect(taskIntent('创建关于周会的公告草稿').goal).not.toEqual(
      taskIntent('创建关于例会的公告草稿').goal,
    )
  })
  it('单个写入动作只能使用指定主体和直接授权的范围', () => {
    const disable = { kind: 'disable' as const, ids: [id] }
    expect(matchesProposalTarget(disable, '停用用户 ' + id, [id], true)).toBe(true)
    for (const text of [
      '查停用用户 ' + id,
      '把用户 ' + id + ' 以外的人都停用',
      '停用包括 ' + id + ' 在内的所有人',
      '请停用组织 ' + id,
      '只停用 ' + id + ' 的下属',
      '停用账户 ' + id + ' 和小林',
      '停用设备 ' + id,
    ]) {
      expect(matchesProposalTarget(disable, text, [id], true)).toBe(false)
    }
  })
  it('改口中的新目标再次重述不重置操作号', () => {
    const text = '取消原操作，改为创建公告草稿，标题为例会，正文为周三'
    const change = taskIntent(text)
    expect(change.goal).toBeDefined()
    const first = nextTaskRule(undefined, change, id, '1'.repeat(64))
    const repeat = nextTaskRule(first.rule, taskIntent(text + '。'), 'again', '1'.repeat(64))
    expect(repeat.supersede).toBeUndefined()
    expect(repeat.rule).toMatchObject({ operation: id, source: id, version: 1, repeatOf: id })
  })
  it('字段级否定只允许修改其余明确授权的字段', () => {
    const change = { kind: 'notice', id, content: '周四' } as const
    for (const keep of ['标题不要修改', '不要改标题', '标题保持不变']) {
      const text = '把公告 ' + id + ' 的' + keep + '，只改正文为周四'
      expect(matchesProposalTarget(change, text, [id], true)).toBe(true)
      expect(matchesProposalTarget({ ...change, title: '其他' }, text, [id], true)).toBe(false)
    }
  })
  it('字段和主体之外的未解释内容不能静默丢弃', () => {
    const document = '公告 ' + id
    for (const text of [
      document + '，标题改为乙，丙',
      document + '，标题改为乙，另附原邮件',
      '删除' + document + '，标题改为乙',
      '修改公告 ' + id + ' 的标题为乙，再创建一条新公告',
    ]) {
      expect(matchesProposalTarget(notice, text, [id], true)).toBe(false)
    }
    expect(matchesProposalTarget(notice, document + '，标题改为乙，交给我确认', [id], true)).toBe(
      true,
    )
  })

  it('允许明确改值和明确授权润色，不扩大到其他字段', () => {
    for (const text of ['标题改为乙', '请帮我润色标题']) {
      expect(matchesProposalTarget(notice, '公告 ' + id + ' ' + text, [id], true)).toBe(true)
      expect(
        matchesProposalTarget({ ...notice, content: '丙' }, '公告 ' + id + ' ' + text, [id], true),
      ).toBe(false)
    }
    expect(matchesProposalTarget(all, '请导出启用字典 CSV', [], true)).toBe(true)
    expect(
      matchesProposalTarget(
        { ...item, code: 'order_status', value: 'paid' },
        '给 order_status 新增已付，值 paid',
        [],
        true,
      ),
    ).toBe(true)
  })
})

describe('写卡、页面交接与任务目标一致', () => {
  const user = '0195b4e2-0000-7000-8000-000000000010'
  const other = '0195b4e2-0000-7000-8000-000000000011'
  const draft = { title: '甲，乙', content: '下周三' }
  const notice = '创建公告草稿，标题为“甲，乙”，正文为下周三'
  const proposal = (intent: string, input: object = draft) =>
    matchesWriteTarget('createNoticeDraft', input, intent)

  it.each([
    '算了，只讲方法',
    '请取消这项操作，怎么手工创建公告草稿？',
    'Never mind, just explain how to create an announcement draft.',
    'Stop, how do I export users?',
  ])('明确停止优先于同轮的方法追问 %s', (intent) => {
    const pending = nextTaskRule(undefined, taskIntent(notice), user, 'a'.repeat(64))
    const request = taskIntent(intent)
    expect(request).toMatchObject({ cancelled: true, goal: undefined, formReply: false })
    const stopped = nextTaskRule(pending.rule, request, other, null)
    expect(stopped.supersede).toBe(user)
    expect(stopped.rule).toMatchObject({ operation: null, repeatOf: null })
  })

  it.each([
    '可以帮你创建公告草稿',
    '我已经创建公告草稿',
    '请翻译：创建公告草稿',
    '> 创建公告草稿\n这句话是什么意思',
    '示例：创建公告草稿',
    'Please translate: create an announcement draft',
    'I can create a notice draft',
    'Don’t create a notice draft',
    'Please do not create a notice draft',
    'Create a notice draft, just preview it',
  ])('能力说明、引述、预览和否定不产生待审批卡 %s', (intent) => {
    expect(proposal(intent)).toBe(false)
    expect(taskIntent(intent).goal).toBeUndefined()
  })

  it('英文预填禁止提交，取消后不能冒领待答表单，明确创建仍可申请审批', () => {
    const fields = { title: 'Meeting', content: 'Monday' }
    const fill = 'Please prefill a notice, title: Meeting, content: Monday, do not submit'
    expect(matchesPageForm(fill, '/system/notices', fields, false)).toBe(true)
    expect(matchesPageForm(fill, '/system/notices', { ...fields, submit: true }, false)).toBe(false)
    expect(proposal(fill, fields)).toBe(false)
    expect(proposal('Create a notice draft, title: Meeting, content: Monday', fields)).toBe(true)
    const cancel = 'Never mind, title: Meeting, content: Monday'
    expect(taskIntent(cancel).formReply).toBe(false)
    expect(matchesPageForm(cancel, '/system/notices', fields, true, fill)).toBe(false)
  })

  it('导出目标必须完整，续办只能读状态，不重新生成写卡或提案', () => {
    const users = { jobType: 'users', format: 'csv', filters: { status: 'active' } }
    expect(matchesWriteTarget('createExportJob', users, 'Export active users as CSV')).toBe(true)
    for (const text of ['Export users', 'Export disabled users', 'Export active users except me']) {
      expect(matchesWriteTarget('createExportJob', users, text)).toBe(false)
    }
    for (const text of ['继续刚才的导出', '继续导出启用字典', 'Resume the previous export']) {
      expect(taskIntent(text)).toMatchObject({
        checkExport: true,
        resumeOperation: true,
        goal: undefined,
        cancel: false,
      })
      expect(matchesWriteTarget('createExportJob', users, text)).toBe(false)
      expect(
        matchesProposalTarget({ kind: 'export', status: 'active', keyword: '' }, text, [], true),
      ).toBe(false)
    }
    expect(taskIntent('如何恢复出厂设置？')).toMatchObject({
      resumeOperation: false,
      checkExport: false,
      needsReceipt: false,
    })
    expect(taskIntent('Why did the previous export fail?')).toMatchObject({
      checkExport: true,
      goal: undefined,
    })
    expect(taskIntent('Why do exports fail?').checkExport).toBe(false)
    expect(taskIntent('已发布的公告有哪些')).toMatchObject({
      checkNotice: false,
      needsReceipt: false,
    })
  })

  it.each([
    '导出状态未知，请重试',
    '刚才没收到回执，再创建公告草稿',
    '保存超时，取消原操作，改为创建公告草稿',
    '提交后断流，继续创建公告草稿',
    'The submission timed out. Create a notice draft.',
    'The result is unknown, please resubmit',
  ])('结果未知时改口与下一轮重述都不能自动重试 %s', (text) => {
    const plan = taskIntent(text)
    expect(plan).toMatchObject({ condition: 'unresolved', goal: undefined })
    expect(proposal(text)).toBe(false)
    const blocked = nextTaskRule(undefined, plan, user, null)
    const next = nextTaskRule(blocked.rule, taskIntent(notice), other, 'a'.repeat(64))
    expect(next.rule).toMatchObject({ operation: null, condition: 'unresolved', repeatOf: null })
  })

  it('跳转与筛选分别核对，引用和询问不能触发页面命令', () => {
    const pathname = '/system/users'
    const open = (intent: string) =>
      requestedPageAction(intent, 'openPage', { pathname }, '/dashboard', () => '用户管理')
    expect(open('Open /system/users, do not filter')).toEqual({ pathname })
    expect(open('Do not open /system/users, filter active accounts')).toBeUndefined()
    expect(open('翻译：打开用户管理')).toBeUndefined()
    expect(open('> 打开用户管理')).toBeUndefined()
    expect(open('How can I open /system/users?')).toBeUndefined()
    expect(open('我已经打开用户管理，使用了哪些筛选？')).toBeUndefined()
  })

  it('跨资源的编号和附加字段不能被复用为写入目标', () => {
    const input = { id: user, value: '1' }
    const edit = '更新字典项 ' + user + '，值为1'
    expect(matchesWriteTarget('upsertDictItem', input, edit)).toBe(true)
    expect(
      matchesWriteTarget('upsertDictItem', input, '工单 ' + user + '，更新字典项，值为1'),
    ).toBe(false)
    expect(
      matchesWriteTarget('updateSystemParam', input, '更新用户 ' + user + ' 的系统参数，值为1'),
    ).toBe(false)
    expect(
      matchesWriteTarget(
        'setUserStatus',
        { id: user, status: 'disabled', all: true },
        '停用用户 ' + user,
      ),
    ).toBe(false)
  })

  it.each([
    '请提交更改供人工批准',
    '请检查下面的文案“创建公告草稿”',
    '请问能否创建公告草稿',
    '请说明创建公告草稿的流程',
    '暂时不创建公告草稿',
    '不许新建公告草稿',
    '先不要在这个非常长的说明之后替我执行任何创建公告草稿的操作',
    '取消这次创建公告草稿',
    '给出如何创建公告草稿的说明',
    '查阅制度里的创建公告草稿要求',
    '请创建公告草稿，标题为“甲，乙”，正文为下周三，不要做了',
    '不要创建这份公告草稿，请预填另一条公告',
    '请预填公告草稿，不要保存',
    '把原公告改成草稿',
    '创建工单，附上公告草稿',
    'Create a notice draft for another team',
    'Create a notice draft and publish it',
  ])('不允许从未知、询问、引用或否定中推导写入授权 %s', (text) => {
    expect(proposal(text)).toBe(false)
  })
  it('创建只接受用户明确限定的范围，不能增加置顶、角色、部门或发布', () => {
    expect(proposal(notice)).toBe(true)
    expect(proposal(notice + '，不要发布')).toBe(true)
    for (const input of [
      { title: '甲' },
      { content: '下周' },
      { isPinned: true },
      { targetScope: 'roles', targetRoleIds: [user] },
      { targetScope: 'departments', targetDepartmentIds: [user] },
      { noticeType: 'security' },
      { publishNow: true },
    ]) {
      expect(proposal(notice, { ...draft, ...input })).toBe(false)
    }
    expect(
      proposal('创建置顶维护公告草稿，仅面向角色 ' + user, {
        ...draft,
        noticeType: 'maintenance',
        isPinned: true,
        targetScope: 'roles',
        targetRoleIds: [user],
      }),
    ).toBe(true)
    expect(
      proposal('创建公告草稿，仅面向角色 ' + user, {
        ...draft,
        targetScope: 'roles',
        targetRoleIds: [other],
      }),
    ).toBe(false)
    expect(proposal('创建面向财务部的公告草稿')).toBe(false)
    expect(proposal('请给同事小林创建公告草稿')).toBe(false)
  })
  it('明确的受众必须完整，预填不得把未支持的范围默认为全部', () => {
    const roles = { targetScope: 'roles', targetRoleIds: [user] }
    expect.soft(proposal('创建面向全体的公告草稿')).toBe(true)
    expect.soft(proposal('创建公告草稿，受众为全体')).toBe(true)
    expect.soft(proposal('创建公告草稿，只给角色 ' + user, { ...draft, ...roles })).toBe(true)
    expect
      .soft(
        proposal('创建公告草稿，仅面向角色 ' + user + ' 和未指定的团队', { ...draft, ...roles }),
      )
      .toBe(false)
    expect
      .soft(matchesPageForm('请预填面向财务团队的公告', '/system/notices', draft, false))
      .toBe(false)
    expect
      .soft(matchesPageForm('请预填公告，受众为指定团队', '/system/notices', draft, false))
      .toBe(false)
    expect(taskIntent('改为只导出当前列表的启用字典').cancel).toBe(true)
    expect(taskIntent('只导出当前列表的启用字典').goal).toBeDefined()
  })

  it('命令原文的动作和字段必须完整，不能加字段或更换主体', () => {
    const input = { id: user, status: 'disabled' }
    const command = '/tool setUserStatus ' + JSON.stringify(input)
    expect(matchesWriteTarget('setUserStatus', input, command)).toBe(true)
    expect(matchesWriteTarget('setUserStatus', { ...input, id: other }, command)).toBe(false)
    expect(matchesWriteTarget('setUserStatus', { ...input, status: 'active' }, command)).toBe(false)
    expect(proposal(command)).toBe(false)
    expect(
      proposal('/tool createNoticeDraft ' + JSON.stringify(draft), { ...draft, isPinned: true }),
    ).toBe(false)
    expect(matchesWriteTarget('setUserStatus', input, '停用用户 ' + user)).toBe(true)
    expect(matchesWriteTarget('setUserStatus', input, '停用用户 ' + other)).toBe(false)
    expect(matchesWriteTarget('setUserStatus', input, '查询停用用户 ' + user)).toBe(false)
  })
  it('不能将仅预填引为授权写入，参数键和值都必须一致', () => {
    const input = { key: 'sys.site_name', value: '甲，乙' }
    const form = '预填系统参数 sys.site_name，值为“甲，乙”'
    const update = '修改系统参数 sys.site_name，值为“甲，乙”'
    expect(matchesPageForm(form, '/system/params', input, false)).toBe(true)
    expect(matchesPageForm(form, '/system/params', { ...input, value: '甲' }, false)).toBe(false)
    expect(
      matchesPageForm(form, '/system/params', { ...input, key: 'sys.site_title' }, false),
    ).toBe(false)
    expect(matchesPageForm(update, '/system/params', input, false)).toBe(false)
    expect(matchesWriteTarget('updateSystemParam', input, update)).toBe(true)
    expect(matchesWriteTarget('updateSystemParam', input, form)).toBe(false)
    expect(
      matchesWriteTarget('updateSystemParam', { ...input, description: '额外修改' }, update),
    ).toBe(false)
  })
  it('原页面的预填补充只能给原待答请求，不能套用另一页面或另一笔写卡', () => {
    const reply = '标题为“甲，乙”，正文为下周三'
    expect(matchesPageForm(reply, '/system/notices', draft, true)).toBe(true)
    expect(matchesPageForm(reply, '/system/notices', draft, false)).toBe(false)
    expect(matchesPageForm(reply, '/system/params', draft, true)).toBe(false)
    expect(matchesPageForm('请打开公告页面查一下', '/system/notices', draft, true)).toBe(false)
    expect(matchesPageForm(notice, '/system/notices', draft, true)).toBe(false)
    expect(matchesPageForm('填好公告表单，' + reply, '/system/notices', draft, false)).toBe(true)
  })
  it('不接受部门子串、仅统计、候选混用或否定的勾选指令', () => {
    expect(matchesDepartmentSelection('全选研发中心停用账号', '研发中心')).toBe(true)
    for (const text of [
      '全选新研发中心停用账号',
      '统计研发中心停用账号',
      '别全选研发中心停用账号',
      '全选研发中心和运营中心停用账号',
      '全选研发中心停用账号中的前五个',
    ]) {
      expect(matchesDepartmentSelection(text, '研发中心')).toBe(false)
    }
  })
  it('页面名单必须是完整所选账号，限定子集时不可扩大', () => {
    for (const text of [
      '把跨页勾选的账号交给另一人复核，批准后停用',
      '停用所选账号',
      '申请停用已选中的用户',
    ]) {
      expect(matchesDisableSelection(text)).toBe(true)
    }
    for (const text of [
      '停用所选账号的前五位',
      '只停用所选中的销售部成员',
      '所选账号里哪些已停用？',
      '别停用已勾选的账号',
    ]) {
      expect(matchesDisableSelection(text)).toBe(false)
    }
  })
  it('只提供一个公告字段时允许追问，模型不能擅自补齐另一字段', () => {
    const text = '预填公告，标题为“甲，乙”'
    expect(matchesPageForm(text, '/system/notices', { ask: true }, false)).toBe(true)
    expect(matchesPageForm(text, '/system/notices', draft, false)).toBe(false)
    expect(matchesPageForm(text + '，请帮我生成正文', '/system/notices', draft, false)).toBe(true)
  })
  it('其他资源的同形字段不可借用写卡，不能忽略额外范围', () => {
    const param = { id: user, value: '1' }
    expect(matchesWriteTarget('updateSystemParam', param, '修改系统参数 ' + user + '，值为1')).toBe(
      true,
    )
    expect(matchesWriteTarget('updateSystemParam', param, '修改用户 ' + user + '，值为1')).toBe(
      false,
    )
    const item = { dictTypeId: user, label: '已付', value: 'paid' }
    expect(
      matchesWriteTarget('upsertDictItem', item, '给字典 ' + user + ' 添加已付，值 paid'),
    ).toBe(true)
    expect(
      matchesWriteTarget('upsertDictItem', item, '给用户 ' + user + ' 添加已付，值 paid'),
    ).toBe(false)
    expect(proposal(notice + '，受众为财务团队')).toBe(false)
    expect(proposal(notice + '，范围是测试组')).toBe(false)
    expect(proposal(notice + '，另存为文件')).toBe(false)
    expect(proposal(notice + '，不要修改原有公告，另发给审核人')).toBe(false)
  })
})

describe('工作台布局澄清', () => {
  const caps = { audit: false, ops: false }
  const definition = applyWorkbenchEdits(
    createWorkbenchPreset(caps),
    [
      {
        op: 'add',
        id: 'another',
        card: { type: 'Trend', props: { scope: 'personal', range: '7d', width: 'half' } },
      },
    ],
    caps,
  )
  const draft: WorkbenchDraft = {
    base: {
      definition,
      revision: 3,
      readOnly: false,
      title: '测试',
      versionId: null,
      sourceVersionId: null,
      createdAt: null,
      presetRevision: 'v1',
    },
    definition,
    edits: [],
    complete: false,
  }

  it.each([
    ['删除趋势图', 'remove', { op: 'remove', id: 'another' }],
    ['把趋势图拉宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['工作台上那张趋势图调宽到整行', 'full', { op: 'resize', id: 'another', width: 'full' }],
    ['请把工作台的趋势图放宽', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['帮我把趋势图调宽一点', 'widen', { op: 'resize', id: 'another', width: 'wide' }],
    ['把趋势图变窄', 'narrow', { op: 'resize', id: 'another', width: 'third' }],
    ['把趋势图移到第一位', 'moveFirst', { op: 'move', id: 'another', index: 0 }],
  ] as const)('第二张按原候选顺序只调整一张 %s', (_text, operation, edit) => {
    const { goal, question } = layoutClarification({ ask: { id: 'card5', operation } }, definition)!
    expect(goal).toEqual({ type: 'layout', ids: ['card5', 'another'], operation })
    expect(question).toContain('第2张')
    const result = resumeLayout({ ...goal, revision: 3 }, 2, draft, caps)
    expect(result.edits).toEqual([edit])
    expect(result.complete).toBe(true)
    expect(result.definition).toEqual(applyWorkbenchEdits(definition, [edit], caps))
    expect(workbenchEntries(result.definition).find(({ id }) => id === 'card5')?.card).toEqual(
      definition.elements.card5,
    )
  })

  it('工作台重名卡必须先澄清，不能直接指定一张或偷换操作', () => {
    const text = '删除工作台趋势图'
    expect(
      matchesLayoutRequest(text, { ask: { id: 'card5', operation: 'remove' } }, definition, false),
    ).toBe(true)
    expect(
      matchesLayoutRequest(text, { edits: [{ op: 'remove', id: 'card5' }] }, definition, false),
    ).toBe(false)
    expect(
      matchesLayoutRequest(
        '把工作台趋势图调窄',
        { ask: { id: 'card5', operation: 'widen' } },
        definition,
        false,
      ),
    ).toBe(false)
    expect(
      matchesLayoutRequest(
        '移除工作台卡片',
        { edits: [{ op: 'remove', id: 'card5' }] },
        definition,
        false,
      ),
    ).toBe(false)
  })

  it('工作台单卡修改不能改变无关指标、周期、宽度方向或位置', () => {
    const base = createWorkbenchPreset(caps)
    const matches = (text: string, edit: object) =>
      matchesLayoutRequest(text, { edits: [edit] }, base, false)
    const card = { type: 'Trend', props: { scope: 'personal', range: '7d', width: 'wide' } }
    const update = '把趋势图的周期改成近7天'
    expect(matches(update, { op: 'replace', id: 'card5', card })).toBe(true)
    for (const other of [
      { ...card, type: 'Distribution' },
      { ...card, props: { ...card.props, range: '90d' } },
      { ...card, props: { ...card.props, width: 'half' } },
      { ...card, props: { ...card.props, scope: 'audit' } },
    ]) {
      expect.soft(matches(update, { op: 'replace', id: 'card5', card: other })).toBe(false)
    }
    expect.soft(matches('把趋势图调宽', { op: 'resize', id: 'card5', width: 'third' })).toBe(false)
    expect.soft(matches('把趋势图移到第一位', { op: 'move', id: 'card5', index: 3 })).toBe(false)
    expect.soft(matches('把近30天的趋势图加到工作台', { op: 'add', id: 'new', card })).toBe(false)
  })

  it('模型只能提交合法的布局操作，不能混入隐藏卡片或隐式重建', () => {
    expect(
      stageLayout(draft, { edits: [{ op: 'remove', id: 'another' }] }, caps).definition.elements
        .card5,
    ).toEqual(definition.elements.card5)
    for (const input of [
      { edits: [{ op: 'removeHidden' }] },
      { edits: [{ op: 'rebuild', cards: [] }] },
      { edits: [{ op: 'remove', id: 'another' }], ordinal: 1 },
    ]) {
      expect(() => stageLayout(draft, input, caps)).toThrow(Error)
    }
    expect(
      layoutClarification({ ask: { id: 'missing', operation: 'remove' } }, definition),
    ).toBeUndefined()
  })

  it('恢复时沿用当前权限与宽度上限，不能退回另一张同名卡片', () => {
    const goal = {
      ...layoutClarification({ ask: { id: 'card5', operation: 'widen' } }, definition)!.goal,
      revision: 3,
    }
    const changed = applyWorkbenchEdits(
      definition,
      [
        {
          op: 'replace',
          id: 'another',
          card: { type: 'Trend', props: { scope: 'audit', range: '7d', width: 'half' } },
        },
      ],
      { ...caps, audit: true },
    )
    expect(() =>
      resumeLayout(
        goal,
        2,
        { ...draft, definition: changed, base: { ...draft.base, definition: changed } },
        caps,
      ),
    ).toThrow('卡片不可用')
    const full = applyWorkbenchEdits(
      definition,
      [{ op: 'resize', id: 'another', width: 'full' }],
      caps,
    )
    expect(() =>
      resumeLayout(
        goal,
        2,
        { ...draft, definition: full, base: { ...draft.base, definition: full } },
        caps,
      ),
    ).toThrow('卡片宽度已达边界')
  })

  it('过期、候选变动、越界、只读及已有其他编辑均不能继续', () => {
    const goal = {
      ...layoutClarification({ ask: { id: 'card5', operation: 'remove' } }, definition)!.goal,
      revision: 3,
    }
    for (const ordinal of [0, 1.5, 3]) {
      expect(() => resumeLayout(goal, ordinal, draft, caps)).toThrow('工作台版本或候选卡片已变化')
    }
    for (const ids of [['card5'], ['another', 'card5'], ['card5', 'card5'], ['card5', 'card6']]) {
      expect(() => resumeLayout({ ...goal, ids }, 2, draft, caps)).toThrow(
        '工作台版本或候选卡片已变化',
      )
    }
    expect(() => resumeLayout({ ...goal, revision: 2 }, 2, draft, caps)).toThrow(
      '工作台版本或候选卡片已变化',
    )
    expect(() =>
      resumeLayout(goal, 2, { ...draft, base: { ...draft.base, readOnly: true } }, caps),
    ).toThrow('当前请求不能这样修改工作台')
    expect(() =>
      resumeLayout(goal, 2, { ...draft, edits: [{ op: 'remove', id: 'card6' }] }, caps),
    ).toThrow('工作台版本或候选卡片已变化')
  })
})
