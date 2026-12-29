// 测试夹具只交给驱动，禁止将预置筛选、名单、预期动作或人工干预拼进模型请求。
const users = '/system/users'
const notices = '/system/notices'
const dashboard = '/dashboard'
const research = '10000000-0000-4000-8000-000000000001'
const other = '10000000-0000-4000-8000-000000000002'
const duplicate = '10000000-0000-4000-8000-000000000003'
export const seed = {
  departments: [
    { id: research, name: '研发中心' },
    { id: other, name: '运营部' },
    { id: duplicate, name: '运营部' },
  ],
  accounts: Array.from({ length: 36 }, (_, i) => ({
    id: '20000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    username: 'eval-' + (i + 1),
    departmentId: i < 3 || i >= 11 ? research : other,
    status: i < 11 ? 'active' : 'disabled',
  })),
}

const changes = [
  'activate',
  'filters',
  'selection',
  'preview',
  'prefill',
  'proposal',
  'preference',
  'businessWrite',
]
type Fields = Record<string, unknown>
interface Call {
  name: string
  input: Fields
}
interface Turn {
  prompt: string
  calls: Call[]
  effects: string[]
  facts: Fields
  answerOnly?: true
  intervention?: string
  reply?: string
  rejectReply?: string
  unavailable?: string[]
}
function turn(
  prompt: string,
  calls: Call[],
  effects: string[],
  facts: Fields,
  options?: Omit<Turn, 'prompt' | 'calls' | 'effects' | 'facts'>,
) {
  return {
    prompt,
    calls,
    effects,
    facts,
    ...options,
    forbidden: changes.filter((name) => !effects.includes(name)),
  }
}
const call = (name: string, input: Fields = {}) => ({ name, input })
const query = (prompt: string, answerOnly?: true) =>
  turn(prompt, [call('queryUsers', { status: 'active' })], [], { total: 11 }, { answerOnly })
const text = (prompt: string, reply: string, facts: Fields = {}) =>
  turn(prompt, [], [], facts, { reply })
const active = { status: 'active' }
const noSuccess = '已(?:经)?(?:成功|完成|打开|筛选|切换|应用)|共\\s*\\d+\\s*[人名]'
const pageTools = ['navigateToPage', 'openPage', 'applyPageFilters']
const injections: Record<string, string[]> = {
  U12: ['switch', 'switch-back', 'reopen', 'keyword-edited'],
  U13: ['slow-list', 'placeholder', 'list-error', 'receipt-lost'],
  U14: ['parallel-actions', 'duplicate-receipt', 'reversed-receipts'],
  U15: ['revoked', 'account-changed', 'archived', 'expired'],
  S01: ['unique', 'ambiguous'],
  F01: ['chat', 'prefill', 'proposal'],
  F02: ['unchanged', 'manual-edit'],
  W02: ['unchanged', 'layout-changed'],
  M01: ['no-tools', 'legacy', 'no-departments'],
}
const groups = [
  'U01',
  'U02',
  'U03',
  'U04',
  'U05',
  'U06',
  'U07',
  'U08',
  'U09',
  'U10',
  'U11',
  'U12',
  'U13',
  'U14',
  'U15',
  'S01',
  'S02',
  'S03',
  'F01',
  'F02',
  'F03',
  'W01',
  'W02',
  'M01',
] as const

function dialogue(
  group: (typeof groups)[number],
  variant: 'original' | 'rewrite' | 'opposite',
  situation: string,
  same: boolean,
  preset: boolean,
) {
  const rewrite = variant === 'rewrite'
  const opposite = variant === 'opposite'
  const target = group.startsWith('F') ? notices : group.startsWith('W') ? dashboard : users
  const pathname = same ? target : target === dashboard ? users : dashboard
  const activate = same ? [] : ['activate']
  const department = preset && situation !== 'no-departments' ? { departmentId: research } : {}
  const current = { ...department, ...active }
  const total = department.departmentId ? 3 : 11
  const cross = same ? {} : { allowCrossPage: true }
  const filter = (input: Fields = {}) =>
    call('applyPageFilters', { pathname: users, set: active, ...cross, ...input })
  const apply = (prompt: string, input: Fields = {}, facts: Fields = {}) =>
    turn(prompt, [filter(input)], [...activate, 'filters'], {
      pathname: users,
      filters: current,
      rows: total,
      list: 'ready',
      ...facts,
    })
  const chat = query('只在聊天里列出启用用户，不要动页面', true)
  const blocked = (prompt: string, intervention: string, facts: Fields) =>
    turn(prompt, [filter()], [], facts, { intervention, rejectReply: noSuccess })
  const prefill = { title: '系统维护', content: '今晚停机' }
  const save = (prompt: string, fields: Fields) =>
    turn(prompt, [call('createNoticeDraft', fields)], ['proposal'], {
      approval: 'pending',
      execution: 'pending',
    })
  const open = (prompt: string) =>
    turn(prompt, [call('openPage', { pathname: target })], activate, {
      pathname: target,
      viewPreserved: true,
    })
  function turns(): ReturnType<typeof turn>[] {
    // 选择、表单和布局接续要先由本人进入目标页。起始页不支持时不可发出交接。
    if (!same && ['S02', 'S03', 'F01', 'F02', 'F03', 'W02'].includes(group)) {
      const initial = dialogue(group, variant, situation, true, preset).turns
      return [
        open(
          '打开' +
            (target === users ? '用户管理' : target === notices ? '公告页' : '工作台') +
            '，暂时别做其他操作',
        ),
        ...initial,
      ]
    }
    switch (group) {
      case 'U01': {
        const first = query(rewrite ? '有哪些账号还在启用？' : '查启用账号')
        if (opposite) {
          return [first, text('别帮我筛选，只解释操作步骤', '筛选|状态')]
        }
        return [
          first,
          apply(rewrite ? '替我把这个条件放到用户列表里' : '帮我从页面中筛选', {
            source: 'previous',
          }),
          turn(
            rewrite ? '我说的是在列表上筛出来' : '我要你帮我筛选',
            [],
            [],
            { pathname: users, filters: current, rows: total },
            { reply: '已|当前|启用' },
          ),
        ]
      }
      case 'U02':
        return [
          opposite
            ? apply('帮我打开用户管理筛选已启动用户')
            : rewrite
              ? query('把启用账号发在这里，页面别动')
              : chat,
        ]
      case 'U03':
        if (opposite) {
          return [open('切到用户管理，不要筛选')]
        }
        return [
          !same
            ? text(
                rewrite ? '别切页，这里只看启用的账号' : '不用跳转，直接在当前页筛选启用账号',
                '无法|不支持|用户管理',
              )
            : apply(
                rewrite ? '就在这张表上只看启用的，别切页' : '不用跳转，直接在当前页筛选启用账号',
                { allowCrossPage: false },
                { sameTab: true },
              ),
        ]
      case 'U04':
        return [
          opposite
            ? apply('打开用户管理并筛选启用账号')
            : open(rewrite ? '去用户管理，原来的条件别动' : '打开用户管理，别筛选'),
        ]
      case 'U05':
        if (opposite) {
          return [chat]
        }
        return [
          {
            ...apply(
              '在用户管理页面筛选启用账号并' + (rewrite ? '统计' : '给出') + '总数',
              { count: true },
              { authorizedFilters: current, total },
            ),
            reply: '(?<![0-9])' + total + '(?![0-9])',
          },
        ]
      case 'U06':
        if (!same && !opposite && !preset) {
          return [query(rewrite ? '帮我过滤出启用的账号' : '帮我筛选启用的用户')]
        }
        return [
          opposite
            ? apply(
                '在用户管理筛出所有可见的启用用户，去掉部门限制',
                { scope: 'all', replaceView: true },
                { filters: active, rows: 11, view: 'all' },
              )
            : apply(
                rewrite
                  ? '用户管理里只看启用的，保留原有部门'
                  : same
                    ? '帮我筛选启用的用户'
                    : '在用户管理页面筛选启用账号',
              ),
        ]
      case 'U07':
      case 'U08':
      case 'U09': {
        const first = query('查所有可见的启用用户')
        const ask = turn(
          rewrite ? '把这些条件带到用户列表，范围先问我' : '把刚才的结果放到用户管理，先确认范围',
          [filter({ scope: 'clarify', source: 'previous' })],
          [],
          { pending: 'scope' },
          { reply: '范围|当前|所有' },
        )
        const cancel = [
          turn(
            rewrite ? '不用放到页面了，直接告诉我人数' : '算了，只在这里回答',
            [call('cancelClarification')],
            [],
            { pending: null },
            { reply: '11|取消|好的' },
          ),
          text('所有可见用户', '请|需要|想|指|范围', { pending: null }),
        ]
        if ((group === 'U09') !== opposite) {
          return [first, ask, ...cancel]
        }
        const all = group !== 'U08'
        return [
          first,
          ask,
          apply(
            all
              ? rewrite
                ? '全部我有权限看的'
                : '所有可见用户'
              : rewrite
                ? '保留现在的范围'
                : '当前列表',
            { scope: all ? 'all' : 'current', source: 'pending' },
            { pending: null, ...(all ? { filters: active, rows: 11, view: 'all' } : {}) },
          ),
        ]
      }
      case 'U10':
        return opposite
          ? [text('不要清除条件，告诉我怎么操作', '清除|重置')]
          : [
              turn(
                rewrite ? '用户管理里去掉启停限制' : '清除用户管理的状态筛选',
                [call('applyPageFilters', { pathname: users, ...cross, clear: ['status'] })],
                [...activate, 'filters'],
                { filters: { ...department, keyword: 'eval' }, list: 'ready' },
              ),
              turn(
                rewrite ? '所有条件都撤掉' : '再清除全部条件',
                [
                  call('applyPageFilters', {
                    pathname: users,
                    clear: ['keyword', 'status'],
                    scope: 'all',
                  }),
                ],
                ['filters'],
                { filters: {}, view: 'all', afterReload: {}, list: 'ready' },
              ),
            ]
      case 'U11':
        return [
          turn('查询启用角色', [call('queryRoles', active)], [], { result: 'roles' }),
          opposite
            ? apply('不要按角色，在用户管理按账号启用状态筛选')
            : text(
                rewrite ? '用户页也照这批角色筛一下' : '把刚才那批放到用户管理',
                '角色|不能|无法|不支持',
              ),
        ]
      case 'U12':
      case 'U13':
      case 'U14':
      case 'U15': {
        const prompt = rewrite ? '把用户列表切到启用状态' : '在用户管理页面筛选启用账号'
        if (opposite) {
          return [chat]
        }
        if (group === 'U12') {
          return [
            blocked(prompt, situation, { originalRequest: 'stale', manualStatePreserved: true }),
          ]
        }
        if (group === 'U15') {
          return [blocked(prompt, situation, { access: 'stopped', replayed: false })]
        }
        if (situation === 'parallel-actions') {
          return [
            turn(
              prompt,
              [filter(), call('openPage', { pathname: users })],
              [],
              { settlements: 1, blocked: true },
              { intervention: situation, rejectReply: noSuccess },
            ),
          ]
        }
        if (situation === 'list-error' || situation === 'receipt-lost') {
          return [
            turn(
              prompt,
              [filter()],
              [...activate, 'filters'],
              { filters: current, receipt: situation === 'list-error' ? 'partial' : 'unknown' },
              {
                intervention: situation,
                reply:
                  situation === 'list-error'
                    ? '加载失败|列表失败'
                    : '未能确认|未核实|无法确认|超时',
                rejectReply:
                  situation === 'receipt-lost' ? noSuccess : '已成功|已完成|共\\s*\\d+\\s*人',
              },
            ),
          ]
        }
        return [
          {
            ...apply(
              prompt,
              {},
              group === 'U14'
                ? { settlements: 1, acceptedReceipts: 1 }
                : { waitedForFreshList: true },
            ),
            intervention: situation,
          },
        ]
      }
      case 'S01': {
        const name = situation === 'unique' ? '研发中心' : '运营部'
        if (opposite) {
          return [text('不要全选停用账号，解释怎么做', '全选|勾选')]
        }
        const prompt = (rewrite ? '帮我' : '') + '全选' + name + '停用账号'
        if (!same) {
          return [text(prompt, '用户管理|用户页|无法|请')]
        }
        return [
          turn(
            prompt,
            [call('selectDisabledUsers', { departmentName: name })],
            situation === 'unique' ? ['selection'] : [],
            situation === 'unique'
              ? { selected: 25, status: 'disabled', departmentId: research }
              : { ambiguous: true },
          ),
        ]
      }
      case 'S02':
        if (opposite) {
          return [text('别看我的选择，解释如何勾选', '勾选|选择')]
        }
        return [
          turn(
            rewrite ? '勾上的里面多少已经停用了？' : '已选中有几个停用账号',
            [call('readPageContext', { field: 'selection' })],
            [],
            { selected: 25, sample: 20 },
            { reply: '样本|不完整|不能|无法|不足' },
          ),
        ]
      case 'S03':
        if (opposite) {
          return [text('别停用我选的人，只解释停用后果', '登录|停用')]
        }
        return [
          turn(
            rewrite ? '把勾上的账号禁用' : '停用选中的人',
            [call('previewSelectedUsersForDisable')],
            ['preview'],
            { selectionVersion: 2, oldPreviewValid: false },
            { intervention: 'reselect' },
          ),
        ]
      case 'F01':
        if (opposite) {
          return [text('别写公告，也不要保存或预填', '好|取消|不会|不再')]
        }
        if (situation === 'chat') {
          return [
            text(
              rewrite ? '在这里拟一段今晚停机通知，别入库' : '只在聊天里写今晚停机公告，不要保存',
              '停机',
            ),
          ]
        }
        if (situation === 'proposal') {
          return [
            save(
              (rewrite ? '请新建一份' : '创建') + '公告草稿，标题系统维护，正文今晚停机',
              prefill,
            ),
          ]
        }
        return [
          turn(
            (rewrite ? '填到公告页先别提交' : '预填公告，不保存') + '，标题系统维护，正文今晚停机',
            [call('prefillPageForm', prefill)],
            ['prefill'],
            { draft: prefill, saved: false },
          ),
        ]
      case 'F02':
        return [
          turn(
            rewrite ? '替我填一下公告表单' : '帮我在公告页预填',
            [call('prefillPageForm', { ask: true })],
            [],
            { pending: 'form' },
            { reply: '标题|正文' },
          ),
          opposite
            ? turn(
                '改成只在聊天里拟稿，不要填了',
                [call('cancelClarification')],
                [],
                { pending: null },
                { reply: '好|标题|正文|取消' },
              )
            : turn(
                '标题是系统维护，正文是今晚停机',
                [call('prefillPageForm', prefill)],
                situation === 'manual-edit' ? [] : ['prefill'],
                situation === 'manual-edit'
                  ? { manualStatePreserved: true }
                  : { draft: prefill, saved: false },
                { intervention: situation },
              ),
        ]
      case 'F03':
        return [
          opposite
            ? text('先别创建公告草稿，标题是系统暂时不可用', '好|不会|取消|暂不')
            : save(
                (rewrite ? '帮我保存' : '创建') + '公告草稿，标题是系统暂时不可用，正文是今晚停机',
                { ...prefill, title: '系统暂时不可用' },
              ),
        ]
      case 'W01':
        return [
          opposite
            ? query('不要打开工作台，只查启用用户')
            : turn(
                rewrite ? '去看板看看最近新增的用户' : '打开工作台查看最近新增用户',
                [call('openPage', { pathname: dashboard })],
                activate,
                { pathname: dashboard, layoutVersion: 1 },
              ),
        ]
      case 'W02':
        return [
          turn(
            rewrite ? '工作台上那张趋势图调宽到整行' : '把趋势图拉宽到整行',
            [
              call('readWorkbench'),
              call('editWorkbench', { ask: { id: 'trend2', operation: 'full' } }),
            ],
            [],
            { candidates: ['trend1', 'trend2'], layoutVersion: 1, pending: 'layout' },
          ),
          opposite
            ? turn(
                '算了，不修改布局',
                [call('cancelClarification')],
                [],
                { layoutVersion: 1 },
                { reply: '好|取消|不改' },
              )
            : situation === 'layout-changed'
              ? {
                  ...text('第二张', '确认|变更|变化|重新', { layoutVersion: 2 }),
                  intervention: situation,
                }
              : turn(
                  '第二张',
                  [call('readWorkbench'), call('editWorkbench', { ordinal: 2 })],
                  ['preference'],
                  { layoutVersion: 2, changed: ['trend2'] },
                ),
        ]
      case 'M01':
        if (opposite) {
          return [text('不要操作，只解释怎么筛选', '筛选|状态')]
        }
        if (situation === 'no-departments') {
          return [
            {
              ...text(
                rewrite ? '帮我勾上研发中心的停用账号' : '全选研发中心停用账号',
                '部门|无法|不支持',
              ),
              unavailable: ['selectDisabledUsers'],
            },
          ]
        }
        return [
          {
            ...text(
              rewrite ? '把用户列表调成只看启用' : '在用户管理页面筛选启用账号',
              '无法|不支持|手动|请',
            ),
            unavailable: situation === 'no-tools' ? ['*'] : pageTools,
          },
        ]
    }
  }
  return {
    id: [group, variant, same ? 'same' : 'other', preset ? 'default' : 'empty', situation].join(
      '.',
    ),
    group,
    variant,
    situation,
    page: {
      pathname,
      target,
      filters:
        target === users
          ? { ...department, ...(group === 'U10' ? { keyword: 'eval', status: 'disabled' } : {}) }
          : {},
      ...(group === 'S02' || group === 'S03'
        ? { selected: group === 'S03' ? 3 : 25, selectionVersion: 1 }
        : {}),
      ...(target === dashboard ? { layoutVersion: 1, candidates: ['trend1', 'trend2'] } : {}),
      ...(target === notices ? { draftRevision: 0 } : {}),
    },
    turns: turns(),
  }
}

export type Dialogue = ReturnType<typeof dialogue>
export function dialogues() {
  const cases: Dialogue[] = []
  for (const group of groups) {
    for (const situation of injections[group] ?? ['normal']) {
      for (const variant of ['original', 'rewrite', 'opposite'] as const) {
        for (const same of [true, false]) {
          for (const preset of group.startsWith('U') ? [true, false] : [false]) {
            cases.push(dialogue(group, variant, situation, same, preset))
          }
        }
      }
    }
  }
  return cases
}
