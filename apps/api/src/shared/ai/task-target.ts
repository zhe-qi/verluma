import { z } from 'zod'

import type { ProposedChange } from '@verluma/contract'

// 工具参数是 JSON。对象键的顺序不影响目标，增删字段、修改值或调整数组次序都会改变目标。
function sameTarget(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameTarget(item, right[index]))
    )
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
    return false
  }
  const fields = Object.entries(left)
  return (
    fields.length === Object.keys(right).length &&
    fields.every(
      ([key, value]) => Object.hasOwn(right, key) && sameTarget(value, Reflect.get(right, key)),
    )
  )
}

const quoted = new Map([
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['‘', '’'],
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['《', '》'],
])
const fieldNames = [
  ['title', /标题|\btitle\b/iu],
  ['content', /正文|内容|\b(?:body|content)\b/iu],
  ['key', /键名|参数键|键(?=为|是|[:：=])|\bkey\b/iu],
  ['value', /参数值|值|\bvalue\b/iu],
  ['description', /说明|描述|\bdescription\b/iu],
  ['label', /标签|\blabel\b/iu],
] as const
type Field = (typeof fieldNames)[number][0]
type Assignment = { mode: 'exact'; value: string } | { mode: 'keep' | 'rewrite' | 'unclear' }
type Fields = Partial<Record<Field, Assignment>>
const assignment =
  /^(?:修改为|修改成|改为|改成|换为|换成|更新为|设为|设置为|替换为|调整为|填写为|写成|改作|改到|填为|填写|写为|等于|为|是|[:：=]|to\b|is\b)\s*/iu
const rewrite =
  /润色|改写|重写|优化|生成|拟(?:写|定)|撰写|代写|\b(?:polish|rewrite|generate|compose)\b/i
const preserve = /不(?:要|用|必|动|改|变|做)|保持|勿|别|无需|保留|do not|unchanged/i
const correction =
  /^(?:请|麻烦|再|现在|帮我|把|将|我想|想要|只|仅|\s)*(?:改(?:成|为|做)|换(?:成|为)|更正|纠正|改口|重新指定)/u

// 只在引号外切分操作和字段。不得把引号内的分隔符、否定、ID 或命令当成用户指令。
function splitRequest(text: string) {
  const parts: { raw: string; mask: string }[] = []
  const stack: string[] = []
  let offset = 0
  let mask = ''
  function flush(end: number) {
    const raw = text.slice(offset, end).trim()
    if (raw) {
      parts.push({ raw, mask: mask.trim() })
    }
    offset = end + 1
    mask = ''
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (stack.length && char === '\\') {
      i++
      mask += '□□'
    } else if (char === stack.at(-1)) {
      stack.pop()
      mask += '□'
    } else if (
      char === "'" &&
      /[a-z]/i.test(text[i - 1] ?? '') &&
      /[a-z]/i.test(text[i + 1] ?? '')
    ) {
      mask += stack.length ? '□' : char
    } else if (quoted.has(char)) {
      stack.push(quoted.get(char)!)
      mask += '□'
    } else if (!stack.length && /[，,。；;！？!?\n]/.test(char)) {
      flush(i)
    } else {
      mask += stack.length ? '□' : char
    }
  }
  flush(text.length)
  return { parts, unclosed: stack.length > 0 }
}

function literal(value: string): string | undefined {
  const close = quoted.get(value[0] ?? '')
  if (!close) {
    return /[“”「」『』‘’"《》]/.test(value) ? undefined : value
  }
  return value.endsWith(close) ? value.slice(1, -1).trim() : undefined
}

function readField({ raw, mask: part }: { raw: string; mask: string }) {
  let found: { name: Field; start: number; end: number } | undefined
  for (const [name, pattern] of fieldNames) {
    const match = pattern.exec(part)
    if (match && (!found || match.index < found.start)) {
      found = { name, start: match.index, end: match.index + match[0].length }
    }
  }
  if (!found) {
    return
  }
  const { name, end } = found
  const after = raw.slice(end).trim()
  const operator = assignment.exec(after)?.[0]
  const head = part.slice(0, end) + (operator ?? '')
  if (!operator && (preserve.test(after) || preserve.test(part.slice(0, found.start)))) {
    return { name, head: part, field: { mode: 'keep' } as const }
  }
  if (!operator && rewrite.test(part)) {
    return { name, head: part, field: { mode: 'rewrite' } as const }
  }
  // “说明下一步”不是参数说明，“内容是什么”也不是赋值。
  if (
    (!operator && (name === 'description' || name === 'value' || name === 'key')) ||
    /^(?:什么|怎么|如何|否|多少|不是|哪个|哪一|哪些)/.test(after.slice(operator?.length ?? 0))
  ) {
    return
  }
  const value = literal(after.slice(operator?.length ?? 0).trim())
  const field: Assignment =
    value && !/^(?:应该|需要|能不能)/.test(value) ? { mode: 'exact', value } : { mode: 'unclear' }
  return { name, head, field, assigned: !!operator }
}

const newTask =
  /^(?:请|麻烦|现在|再|帮我|\s)*(?:新任务|另起(?:一项|一个)?任务|独立任务|重新开始|另(?:建|做|创建|办)一(?:份|条|次)|new task\b)[，,。:：\s]*/i
const cancel =
  /取消|撤销|暂停|放弃|算了|作废|终止|中止|停止|不(?:要|用|必)?(?:做|办|弄|处理|继续)了|不用了|不要了|\b(?:cancel|abort|stop|instead|never mind|nevermind|forget it)\b/i
const stopInstruction =
  /^(?:请|麻烦|帮我|先|还是|please\s+|\s)*(?:取消|撤销|暂停|放弃|作废|终止|中止|停止|算了|不用了|不要了|不办了|\b(?:cancel|abort|stop|never mind|nevermind|forget it)\b)(?!.*(?:吗|呢|会怎么|会怎样|有什么|什么意思|是什么意思|后果))/i
const negative =
  /(?:不要|不再|不用|不必|无需|禁止|不准|不许|不得|不能|不允许|请勿|切勿|(?<![分区特])别|莫要|先不|暂时?不|勿|不(?=创建|新建|新增|提交|保存|执行|导出|预填|改|发布|停用|启用)|\b(?:not|don['’]t|can['’]t|cannot|never|no|without|avoid)\b)/i
const actionWords =
  /操作|办理|继续|申请|执行|提交|发起|修改|编辑|更新|变更|改|创建|新建|新增|添加|增加|生成|删除|移除|发布|保存|写入|导出|停用|禁用|启用|批准|审批|预填|填表|填写|填入|填好|勾选|选中|全选|放到|跳转|打开|筛选|过滤|前往|切换|\b(?:execute|submit|create|add|edit|update|delete|publish|save|export|disable|enable|approve|pre-?fill|fill|open|go to|navigate|filter)\b/iu
const prefill =
  /预填|填(?:好|写|入|表)|帮我填|(?:^|请|先|只|给我)填(?:\s|一|这|到|个|公告)|\b(?:pre-?fill|fill(?: in| out)?)\b/i
const notice = /公告|通知草稿|\b(?:notices?|announcements?)\b/i
const dict = /字典|\bdictionar(?:y|ies)\b/i
const exporting = /导出|\bexport\b/i
const status =
  /状态|发布|撤回|上线|下线|上架|下架|可见|能(?:看|收)到|看得到|公开|发(?:出|过|了|没|布)|草稿|\b(?:status|published|draft|revoked|visible|live)\b/i
const question =
  /如何|怎么|为什么|什么|哪些|哪种|是否|是不是|能否|可否|有没有|可不可以|能不能|多少|几个|数量|总数|步骤|教程|教我|只(?:查|看|讲|解释)|仅(?:查|看|解释)|[吗呢？?]|\b(?:how|why|guide|whether|can i|could i|has|was|is)\b/i
const instruction =
  /如何|怎么(?:做|操作|发布|创建|修改|预填|填写)|步骤|教程|教我|手工|(?:^|请)(?:帮我)?(?:解释|讲解|说明|介绍|告诉我)|\b(?:how to|guide|explain)\b/i
// 引述、示例、预演与讨论不表达执行意图。字段值已经由 splitRequest 和 readField 隔离。
const discussion =
  /示例|举例|例如|假如|假设|模拟|演示|翻译|复述|引用|原话|你说|他说|她说|(?:只|仅)(?:需|要)?(?:写|拟|讲|回答|预览|展示)|(?:只|仅)在聊天|在聊天里|只读|草拟|拟一|文案|\b(?:example|pretend|simulate|preview|hypothetical|translate|quote|describe|tutorial|what|when|would|could|should|can you|read.only|just answer|only explain)\b/i

export function unresolvedOperation(text: string) {
  return /(?:结果|操作|保存|提交|申请|导出|审批|请求|状态|回执)(?:还|仍|尚)?(?:未明|未知|未确认|不确定|不明|超时|没收到回执)|(?:没(?:有)?|未)收到(?:提交|操作|保存|导出)?回执|(?:保存|提交|导出)(?:后|时)(?:断流|断线|断网|连接中断)|\b(?:pending confirmation|(?:outcome|result|status|receipt) (?:is )?(?:still )?(?:unknown|missing|unclear|unconfirmed)|(?:no|missing) receipt|(?:save|submission|export|request) timed out)\b/i.test(
    text,
  )
}
const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi
const scopeWords =
  /当前(?:的)?(?:页|列表|条件|筛选|结果|选中)|本页|这一页|页面|列表中|列表里|已选|所选|勾选|选中|筛选结果|当前范围|\b(?:current|selected|filtered|this page)\b/i

export const restrictionSchema = z.enum([
  'notice',
  'export',
  'form',
  'user',
  'dict',
  'param',
  'layout',
  'all',
])
type Restriction = z.output<typeof restrictionSchema>

function actionScope(text: string): Restriction {
  if (exporting.test(text)) {
    return 'export'
  }
  if (prefill.test(text)) {
    return 'form'
  }
  if (notice.test(text)) {
    return 'notice'
  }
  if (dict.test(text)) {
    return 'dict'
  }
  if (/系统参数|\bparam/i.test(text)) {
    return 'param'
  }
  if (/用户|账号|停用|禁用|\buser/i.test(text)) {
    return 'user'
  }
  if (/工作台|首页|卡片/.test(text)) {
    return 'layout'
  }
  return 'all'
}

export function toolScope(name: string): Restriction {
  switch (name) {
    case 'createNoticeDraft':
      return 'notice'
    case 'createExportJob':
      return 'export'
    case 'setUserStatus':
    case 'selectDisabledUsers':
    case 'previewSelectedUsersForDisable':
      return 'user'
    case 'upsertDictItem':
      return 'dict'
    case 'updateSystemParam':
      return 'param'
    case 'prefillPageForm':
    case 'inspectDictionary':
      return 'form'
    case 'editWorkbench':
      return 'layout'
    default:
      return 'all'
  }
}

export function proposalScope(change: ProposedChange): Restriction {
  switch (change.kind) {
    case 'notice':
      return 'notice'
    case 'export':
      return 'export'
    case 'disable':
      return 'user'
    case 'item':
      return 'dict'
  }
}

// 显式工具命令也只能请求本身的完整参数。后续模型换工具、加字段或省略字段都不能复用。
function exactCommand(text: string) {
  const match = /^\/tool ([a-zA-Z][a-zA-Z0-9_]*)\s+(\{[\s\S]*\})$/.exec(text)
  if (!match) {
    return
  }
  try {
    const args = z.record(z.string(), z.json()).safeParse(JSON.parse(match[2]!)).data
    return args && { name: match[1]!, args }
  } catch {
    return null
  }
}

export function parseTaskRequest(intent: string) {
  const original = intent.trim()
  const independent = newTask.test(original)
  const raw = original
    .replace(newTask, (prefix) => (/另(?:建|做|创建|办)/.test(prefix) ? '创建' : ''))
    .trim()
  const command = exactCommand(raw)
  const { parts, unclosed } = splitRequest(command ? '' : raw.replace(/^[ \t]*>.*$/gm, ''))
  // 在“取消 A，改为 B”中，后半句必须能独立表达完整的新目标。
  const replacement = parts.findIndex(({ mask }, index) => index > 0 && correction.test(mask))
  const replace =
    replacement > 0 &&
    parts.slice(0, replacement).some(({ mask }) => cancel.test(mask) || negative.test(mask))
  const clauses = replace ? parts.slice(replacement) : parts
  if (replace) {
    const first = clauses[0]!
    first.raw = first.raw.replace(correction, '')
    first.mask = first.mask.replace(correction, '')
  }
  const fields: Fields = {}
  let invalidFields = unclosed || command === null
  let hasAssignment = false
  const instructions: string[] = []
  const trailing: string[] = []
  for (const part of clauses) {
    const result = readField(part)
    if (!result) {
      if (hasAssignment) {
        trailing.push(part.mask)
      }
      instructions.push(part.mask)
      continue
    }
    const { name, field, head } = result
    hasAssignment ||= !!result.assigned || field.mode === 'rewrite'
    invalidFields ||= !!fields[name] || field.mode === 'unclear'
    fields[name] = field
    // 特定字段保持不变并非取消整个动作，仍保留 keep 供字段集合校验。
    const instruction =
      field.mode === 'keep'
        ? head.replace(
            /(?:标题|正文|内容)\s*(?:请|先)?(?:不要|不用|无需|不必|不|别|勿)(?:修改|改动|更新|变更|编辑|改|动)$|(?:不要|不用|无需|不必|不|别|勿)(?:修改|改动|更新|变更|编辑|改|动)(?:标题|正文|内容)$/u,
            '',
          )
        : head
    instructions.push(instruction)
  }
  const text = instructions.join('，').normalize('NFKC')
  const ids = [...new Set(((command ? raw : text).match(uuid) ?? []).map((id) => id.toLowerCase()))]
  const denied = instructions.filter((part) => {
    const at = part.search(negative)
    return at !== -1 && actionWords.test(part.slice(at))
  })
  const denies = denied.length > 0
  const noFilter = denied.some((part) => /筛选|过滤|\bfilter\b/i.test(part))
  const noJump = denied.some((part) =>
    /跳转|打开|切换|前往|\b(?:open|go to|navigate)\b/i.test(part),
  )
  const filterOnly =
    noJump &&
    denied.every(
      (part) =>
        !actionWords.test(part.replace(/跳转|打开|切换|前往|\b(?:open|go to|navigate)\b/gi, '')),
    ) &&
    instructions.some((part) => !negative.test(part) && /筛选|过滤|\bfilter\b/i.test(part))
  const openOnly =
    noFilter &&
    denied.every((part) => !actionWords.test(part.replace(/筛选|过滤|\bfilter\b/gi, ''))) &&
    instructions.some(
      (part) => !negative.test(part) && /打开|前往|切换|跳转|\b(?:open|go to)\b/i.test(part),
    )
  const querying =
    /^(?:请|帮我|麻烦|先|仅|只|再|\s)*(?:查|找|看|核实|统计|列出|显示|筛选|搜索|检索|核对|查看|对比|了解|读取|展示|检查|总结|概括|回顾|分析|复核|验证|核验)|\b(?:show|find|list|search|review|verify|summarize)\b/i.test(
      text,
    )
  const filling = prefill.test(text) && !denied.some((part) => /填|fill/i.test(part))
  const interrogative = question.test(text) || instruction.test(text) || /[？?]\s*$/.test(raw)
  // 改口可以改变目标，不能消除同一句中尚未核实的操作结果。
  const unresolved =
    unresolvedOperation(text) ||
    (replace && parts.slice(0, replacement).some(({ mask }) => unresolvedOperation(mask)))
  const stop = instructions.some((part) => stopInstruction.test(part))
  const resumeOperation =
    !stop &&
    !denies &&
    !instruction.test(text) &&
    !discussion.test(text) &&
    /继续|续办|接着|恢复|重试|重新提交|再试一次|\b(?:resume|continue|retry|resubmit)\b/i.test(
      text,
    ) &&
    /导出|操作|任务|提交|审批|申请|保存|预填|创建|停用|禁用|\b(?:export|task|job|operation|request|approval|submit|save|create|disable|pre-?fill)\b/i.test(
      text,
    )
  const readOnly = unresolved || resumeOperation || discussion.test(text)
  const conditionalFill = /(?:没有|找不到|未找到|查不到|不存在|缺失)(?:时|则|就|再|的话)/.test(text)
  const previewOnly =
    filling &&
    !readOnly &&
    !unclosed &&
    (!interrogative || conditionalFill) &&
    !/(?:能否|可否|可不可以|能不能|有哪些|是否|请问|讲解|解释|介绍|如何|怎么).*填|填[^,]*?(?:什么|条件|要求|流程|方法|步骤|吗)/.test(
      text,
    ) &&
    !instruction.test(text) &&
    !cancel.test(text) &&
    !/(?:仅|只)(?:要|需)?(?:查|核对|解释)/.test(text) &&
    denied.every((part) =>
      /保存|提交|发布|创建|执行|操作|\b(?:save|submit|publish|create)\b/i.test(part),
    )
  const create = /创建|新建|新增|建立|\b(?:create|new)\b/i.test(text)
  const draftOnly =
    create &&
    notice.test(text) &&
    /草稿|draft/i.test(text) &&
    denies &&
    denied.every(
      (part) =>
        /发布|publish/i.test(part) && !actionWords.test(part.replace(/发布|\bpublish\b/gi, '')),
    )
  const cancellation =
    stop ||
    (!previewOnly &&
      !draftOnly &&
      !openOnly &&
      !filterOnly &&
      (denies || (cancel.test(text) && !interrogative && !querying)))
  const standaloneCorrection =
    hasAssignment &&
    !notice.test(text) &&
    !previewOnly &&
    !interrogative &&
    !querying &&
    !create &&
    !/字典|参数|\bsys\./.test(text) &&
    !/新增|添加|增加|加上/.test(text)
  const changed =
    replace ||
    standaloneCorrection ||
    (!interrogative &&
      !querying &&
      (instructions.some((part) => correction.test(part)) ||
        /(?:目标|范围|筛选|条件|关键词|对象|编码|名称|账号|部门|角色|状态|值|标签)(?:请)?(?:改|换|变更|调整|更正)/.test(
          text,
        )))
  const duration =
    /后续|之后|一直|接下来|以后|本(?:次)?任务|整个(?:任务|对话)|默认|长期|从现在|今后|往后|\b(?:never|from now on|in future|for this task)\b/i.test(
      text,
    )
  const forbidden = duration
    ? [
        ...new Set(
          denied.flatMap((part) =>
            part
              .split(/或者?|以及|并且|、|\b(?:and|or)\b/i)
              .filter((segment) => actionWords.test(segment))
              .map(actionScope),
          ),
        ),
      ]
    : []
  const tutorial =
    /(?:如何|怎么|怎样)(?:才能|才可以|能|来|让|把|将|去|查|操作|填|发布|撤回|创建|修改|设置)|步骤|教程|教我|是什么意思|区别|(?:什么|哪些|何种)(?:权限|条件|要求)|权限要求|操作流程|\b(?:how to|guide|tutorial|requirements?|difference)\b/i.test(
      text,
    )
  // 说明制度、查看列表或统计数量并未询问某条记录的业务终态。
  const collection =
    notice.test(text) &&
    !ids.length &&
    !/(?:这|那|该|刚才|上一)(?:一)?(?:条|份|个)?公告/.test(text) &&
    /列出|列表|统计|总数|数量|多少(?:条|个|份)|几(?:条|个|份)|所有公告|全部公告|有哪些|哪些公告|\b(?:list|count|how many|which notices|which announcements)\b/i.test(
      text,
    )
  const stateQuestion =
    !tutorial &&
    !collection &&
    !previewOnly &&
    !cancellation &&
    status.test(text) &&
    (interrogative ||
      querying ||
      /状态|核实|核对|查询|查一下|确认一下|(?:还是|是否|是不是)(?:草稿|撤回)|\bstatus\b/i.test(
        text,
      )) &&
    !(create && !interrogative)
  const documentSubject =
    /文档|资料|制度|手册|政策|规范|\b(?:documents?|manuals?|policies|policy|guidelines?)\b/i.test(
      text,
    )
  const checkNotice =
    command?.name === 'getNoticeStatus' ||
    (stateQuestion &&
      (notice.test(text) ||
        (!documentSubject &&
          !exporting.test(text) &&
          /发布|撤回|\b(?:published|revoked)\b/i.test(text))))
  // 省略业务主体的状态追问只可继承核验要求，不能继承上次的 ID、写入或工具参数。
  const noticeFollowup =
    stateQuestion &&
    actionScope(text) === 'all' &&
    !documentSubject &&
    !/菜单|页面|权限|部门|角色|导入|卡片|模型|审批|系统参数|服务/.test(text)
  const checkMenu =
    command?.name === 'diagnoseMenuAccess' ||
    (!tutorial &&
      /用户(?:管理|菜单|页)|角色(?:管理|菜单|页)|\/system\/(?:users|roles)\b|\b(?:user|role) management\b/i.test(
        text,
      ) &&
      /权限|核实|核对|能否|是否能|能(?:打|访|看|进)|可以(?:打|访|看|进)|有权|诊断|进不去|看不到|打不开|\b(?:can|access|permission)\b/i.test(
        text,
      ))
  const checkAccess =
    command?.name === 'diagnoseUserAccess' ||
    (!tutorial &&
      !checkMenu &&
      /用户|账号|成员|\buser\b/i.test(text) &&
      /权限|有权|能否|可以|可否|是否能|能不能|诊断|无权|\b(?:can|access|permission)\b/i.test(
        text,
      ) &&
      /查看|读取|访问|编辑|修改|停用|禁用|\b(?:read|update|disable)\b/i.test(text))
  const checkExport =
    command?.name === 'getExportStatus' ||
    ((resumeOperation || unresolved) && exporting.test(text)) ||
    (!tutorial &&
      exporting.test(text) &&
      /进度|回执|查账|结果|完成|成功|失败|生成了吗|下载了吗|怎么样|如何了|状态|审批通过了吗|\b(?:done|status|progress|result|fail|failed|error)\b/i.test(
        text,
      ) &&
      (ids.length > 0 ||
        /任务|上次|上一次|刚才|刚刚|这次|是否|了吗|了没|回执|查账|如何了|\b(?:last|previous|this|that|task|job)\b/i.test(
          text,
        )))
  const informational =
    !previewOnly &&
    (readOnly ||
      interrogative ||
      tutorial ||
      collection ||
      checkNotice ||
      checkMenu ||
      checkAccess ||
      checkExport ||
      (querying && !/[，,](?:然后|再|并|之后)/.test(text)) ||
      /只(?:需|要)?(?:说明|查询|核对)|仅(?:回答|查询|说明)/.test(text) ||
      /^(?:我|我们|系统)?(?:可以帮你|已经|已)(?:创建|发布|保存|提交|导出|批准)|^(?:审批|申请)(?:已经|已)?通过了|\b(?:i|we|you) (?:can|have|already)\b/i.test(
        text,
      ))
  const editing =
    /改|编辑|修订|更新|润色|优化|换成|换为|\b(?:edit|update|revise|rewrite|polish)\b/i.test(text)
  const action =
    (!!command && toolScope(command.name) !== 'all') ||
    (!informational &&
      !cancellation &&
      !previewOnly &&
      !standaloneCorrection &&
      !filling &&
      (create ||
        editing ||
        /导出|批准|审批通过|审批驳回|提交申请|添加|增加|加上|变更|停用|禁用|启用|删除|发布|撤回|申请|执行|\b(?:export|approve|submit|add|disable|enable|delete|insert|publish|revoke)\b/i.test(
          text,
        )))
  const checking =
    /核实|核对|复核|查账|确认|如何了|进度|结果|完成|成功|怎么样|\b(?:verify|check|done|status)\b/i.test(
      text,
    ) &&
    /操作|回执|申请|审批|保存|提交|执行|导出|写入|发布|停用|\b(?:operation|approval|export|submission)\b/i.test(
      text,
    ) &&
    !tutorial &&
    !collection &&
    !instruction.test(text)
  const cancelled =
    cancellation || (changed && !previewOnly && (!action || actionScope(text) === 'all'))
  return {
    raw: clauses.map((part) => part.raw).join('，'),
    text,
    fields,
    invalidFields,
    trailing,
    ids,
    command,
    create,
    editing,
    previewOnly,
    independent,
    action,
    informational,
    unresolved,
    resumeOperation,
    readOnly,
    formReply: standaloneCorrection && !cancellation && !informational && !invalidFields,
    cancelled,
    changed,
    checkNotice,
    checkAccess,
    checkExport,
    noticeFollowup,
    checkMenu,
    forbidden,
    noFilter,
    noJump,
    subject: notice.test(text)
      ? ('notice' as const)
      : command
        ? toolScope(command.name)
        : actionScope(text),
    scope: command ? toolScope(command.name) : actionScope(text),
    needsReceipt:
      action ||
      previewOnly ||
      resumeOperation ||
      unresolved ||
      checking ||
      checkAccess ||
      checkExport,
  }
}

export type TaskRequest = ReturnType<typeof parseTaskRequest>

// 状态读取和公告编辑必须指向明确命名的业务对象。工单、资料等其他编号不能充当目标。
export function statusTargetId(request: TaskRequest, name: string) {
  const { command, ids, text } = request
  const id = ids[0]
  if (!id || ids.length !== 1 || (name !== 'getNoticeStatus' && name !== 'getExportStatus')) {
    return
  }
  if (command) {
    return command.name === name && z.strictObject({ id: z.uuid() }).safeParse(command.args).success
      ? id
      : undefined
  }
  const [prefix, , repeated] = text.toLowerCase().split(id)
  if (!prefix || repeated !== undefined) {
    return
  }
  const label = prefix
    .replace(/\s+/g, ' ')
    .replace(/ ?\(? ?(?:的? ?(?:编号|id|号))? ?(?:为|是|[:=#])? ?$/i, '')
  const target =
    name === 'getNoticeStatus'
      ? /公告(?:草稿)?$|通知草稿$|\b(?:notice|announcement)$/i
      : /导出(?:任务|作业|单)$|\bexport (?:task|job)$/i
  return target.test(label) ? id : undefined
}

// 只承认明确给出的用户范围。未说明范围、页面筛选或其他限定均不得推定为全量。
function userExportTarget(request: TaskRequest) {
  if (!request.action || request.scope !== 'export' || request.invalidFields) {
    return
  }
  const target =
    /^(?:请|帮我|麻烦|为我|\s)*导出\s*(全部|所有|启用|停用|禁用)的?用户(?:列表)?(?:\s*(?:为\s*)?(csv|xlsx))?[。！!\s]*$/i.exec(
      request.raw,
    ) ??
    /^(?:please\s+)?export\s+(all|active|disabled)\s+users(?:\s+(?:as\s+)?(csv|xlsx))?[.!]?$/i.exec(
      request.raw,
    )
  if (!target) {
    return
  }
  const status = /^(?:全部|所有|all)$/i.test(target[1]!)
    ? undefined
    : /^(?:启用|active)$/i.test(target[1]!)
      ? 'active'
      : 'disabled'
  return {
    jobType: 'users',
    format: target[2]?.toLowerCase() ?? 'csv',
    filters: status ? { status } : {},
  }
}

// 导出接口只有关键词和状态两种筛选。页面未提供可复验的完整筛选快照，不得猜测为全部。
function exportTarget(request: TaskRequest) {
  if (
    !request.action ||
    request.scope !== 'export' ||
    request.invalidFields ||
    scopeWords.test(request.text)
  ) {
    return
  }
  // 结尾的本人核对是现有审批流程。不能跳过确认、换确认人或增加后续动作。
  const text = request.raw.replace(
    /[，,；;]\s*(?:请|再|并|然后)?(?:提交给|交给|交|由|等|待)(?:我|本人)(?:确认|核对)[。.!！]?$/u,
    '',
  )
  if (!dict.test(text)) {
    return
  }
  const clause =
    /(?:关键[词字]|包含|匹配|\b(?:keyword|matching|contains)\b)\s*(?:为|是|等于|=|[:：])?\s*(“[^”]+”|「[^」]+」|"[^"]+"|'[^']+'|[A-Za-z0-9_.:-]+|[\p{Script=Han}]{1,128}?)(?=[\s，,。]|$)/iu.exec(
      text,
    )
  const keyword = clause ? literal(clause[1]!) : ''
  const rest = clause ? text.replace(clause[0], '') : text
  const active = /启用|\bactive\b/i.test(rest)
  const disabled = /停用|禁用|\bdisabled\b/i.test(rest)
  const formats = rest.match(/\b(?:csv|xlsx)\b/gi) ?? []
  if (formats.length > 1) {
    return
  }
  const surplus = rest.replace(
    /(?:请|帮我|再|为我|麻烦|现在|将|把|按|导出|全部|所有|可见|的|启用|停用|禁用|字典|类型|文件|表格|格式|以|为|仅|只|一份|一下|继续|[，,。.\s：:！!])|\b(?:csv|xlsx|export|the|active|disabled|all|dictionaries|dictionary|as|please|by)\b/gi,
    '',
  )
  if (active === disabled || surplus || keyword === undefined || (clause && !keyword)) {
    return
  }
  return {
    status: active ? 'active' : 'disabled',
    keyword,
    format: formats[0]?.toLowerCase() ?? 'csv',
  } as const
}

function itemTarget(request: TaskRequest) {
  const [before, after, extra] = request.raw.split(/新增|添加|增加|加上|\b(?:add|create|insert)\b/i)
  if (!after || extra !== undefined || /或|以及|、|\b(?:or|and)\b/i.test(request.raw)) {
    return
  }
  const parents = before!.split(/[^A-Za-z0-9_.:-]+/).filter(Boolean)
  const qualifier = before!
    .replace(/[A-Za-z0-9_.:-]+/g, '')
    .replace(/请|麻烦|帮我|为|给|向|在|字典|类型|编码|的|下|里|中|[（()），,\s]/g, '')
  if (qualifier) {
    return
  }
  const fields =
    /^\s*(?:字典项|选项)?\s*(?:标签\s*(?:为|是|[=：:])?)?\s*["“「']?([^，,。\s"'”」]+)["”」']?(?:[，,\s]+)(?:(?:值|value)\s*(?:为|是|[=：:])?\s*)?["“「']?([A-Za-z0-9_.:-]+)["”」']?(?:[，,\s]+(?:提交确认|发起申请))?[。！!\s]*$/i.exec(
      after,
    )
  if (parents.length === 1 && fields) {
    return { code: parents[0]!, label: fields[1]!, value: fields[2]! }
  }
}

const ambiguousScope =
  /除外|除了|排除|不含|之外|以外|或者?|任选|任一|其中|并非|不包括|另加|\b(?:except|excluding|exclude|or)\b/i
const userDisabled = /停用|禁用|\bdisable\b/i
const userActive = /启用|\benable\b/i
function statusTarget(request: TaskRequest) {
  const { text, ids } = request
  const active = userActive.test(text)
  // 身份集合已由原文提取，剩下的限定词也必须能完整表达。不能把设备、下属或另一个未具名账号解释成该用户。
  const extra = text
    .replace(uuid, '')
    .replace(
      /请|麻烦|帮我|现在|把|将|这几个|这个|这些|以下|如下|账号|帐号|用户|账户|成员|批量|停用|禁用|启用|设为|设置为|状态|改为|更改为|调整为|的|和|与|以及|[、,:.\s]|\b(?:user|users|account|accounts|id|please|disable|enable|and)\b/gi,
      '',
    )
  if (
    !ids.length ||
    extra ||
    active === userDisabled.test(text) ||
    scopeWords.test(text) ||
    ambiguousScope.test(text) ||
    /所有|全体|全量|全部|包括|所在|部门|角色|同事|字典|公告|参数|及其他/.test(text)
  ) {
    return
  }
  return { status: active ? 'active' : 'disabled', ids: ids.toSorted() }
}

function exactField(field: Assignment | undefined, value: unknown, allowGenerated = false) {
  switch (field?.mode) {
    case 'exact':
      return field.value === value
    case 'rewrite':
      return typeof value === 'string' && !!value.trim()
    case 'keep':
      return value === undefined
    case 'unclear':
      return false
    case undefined:
      return value === undefined || (allowGenerated && typeof value === 'string')
  }
}

function noticeFields(
  request: TaskRequest,
  input: Record<string, unknown>,
  mode: 'create' | 'prefill' | 'edit',
) {
  const { fields, text, invalidFields } = request
  if (invalidFields || Object.keys(fields).some((name) => name !== 'title' && name !== 'content')) {
    return false
  }
  // 未加引号的多段赋值无法与额外操作可靠区分。只排除明确的人工核对、展示和已建模的元数据。
  if (
    request.trailing.some(
      (part) =>
        !/^(?:请|再|并|然后)?(?:提交给|交给|交|由|等|待)?(?:我|本人)(?:确认|核对|保存后请核对)$/.test(
          part,
        ) &&
        !/^(?:(?:请|先|暂时)?(?:不要|不必|不用|无需|不|别|勿)(?:保存|提交|发布|执行)|(?:please )?(?:do not|don['’]t|never) (?:save|submit|publish|execute)\.?)$/i.test(
          part,
        ) &&
        !/^(?:置顶|不置顶|(?:不)?需要置顶|(?:维护|安全)类型|(?:(?:仅|只)?面向|发给|给)?(?:角色|部门)[\s：:0-9a-f、-]+)$/i.test(
          part,
        ),
    )
  ) {
    return false
  }
  if (/删除|移除|撤回|另存|转发|另发/.test(text) || (mode === 'edit' && request.create)) {
    return false
  }
  const impliedTitle = /^(?:(?:请|帮我|先)\s*)*填\s+([^，,]+?)公告(?:[，,]|$)/u
    .exec(request.raw)?.[1]
    ?.trim()
  if (impliedTitle && input['title'] !== impliedTitle) {
    return false
  }
  if (
    /(?:发布|撤回|删除|移除)(?:这|该|原|系统)?公告|发布并|同时发布|直接发布|立即发布|导出|停用账号|系统参数|字典项/.test(
      text,
    )
  ) {
    return false
  }
  // 明确请拟一份新草稿可补写未指定的正文。单字段预填要先追问，编辑现有记录也不得擅自加字段。
  const generate = mode === 'create' || (mode === 'prefill' && !fields.title && !fields.content)
  return (
    exactField(fields.title, input['title'], generate || (mode === 'prefill' && !!impliedTitle)) &&
    exactField(fields.content, input['content'], generate)
  )
}

function noticeSettings({ text, ids }: TaskRequest) {
  const roles = /(?:角色|roles?\b)/i.test(text)
  const departments = /(?:部门|departments?\b)/i.test(text)
  const audience = text.replace(uuid, '#')
  for (const match of audience.matchAll(
    /(?:受众|范围|适用对象|接收人|收件人|可见人群)(?:为|是|[:=])?|面向|针对|指定|发给|给|仅对|只对/g,
  )) {
    const subject = audience.slice(match.index + match[0].length).trim()
    if (!/^(?:角色|部门|全体|所有|大家|我|本人)/.test(subject)) {
      return
    }
  }
  const recipients = audience.replace(
    /(?:角色|部门|\broles?\b|\bdepartments?\b)\s*(?:ids?)?\s*[:=]?\s*#(?:\s*(?:、|,|和|与|以及)\s*#)*(?=$|,|\s*(?:的)?(?:系统|置顶|维护|安全|公告|草稿))/gi,
    '',
  )
  if (
    (roles && departments) ||
    (roles || departments) !== ids.length > 0 ||
    recipients.includes('#') ||
    ambiguousScope.test(text) ||
    /(?:仅|只)允许/.test(text)
  ) {
    return
  }
  const maintenance = /维护公告|维护类型|\bmaintenance\b/i.test(text)
  const security = /安全公告|安全类型|\bsecurity\b/i.test(text)
  if (maintenance && security) {
    return
  }
  return {
    targetScope: roles ? 'roles' : departments ? 'departments' : 'all',
    targetRoleIds: roles ? ids.toSorted() : [],
    targetDepartmentIds: departments ? ids.toSorted() : [],
    isPinned: /置顶|pinned/i.test(text) && !/(?:不|取消|不要)置顶/.test(text),
    noticeType: maintenance ? 'maintenance' : security ? 'security' : 'announcement',
  }
}

const idList = z.array(z.uuid())
// 创建动词必须直接指向公告草稿。“创建工单，附公告草稿”等复合任务不授权单独建公告。
const createDraft =
  /^(?:(?:请|帮我|麻烦|现在|再|先|给我|为我|发起|申请|提交)\s*)*(?:创建|新建|新增|建立)(?:并保存)?(?:一[个份条则])?(?:(?:关于|面向|给|针对|主题为|围绕)[^,]+的)?(?:置顶|维护|安全|系统|普通)*(?:公告|通知)草稿(?=,|$)|^(?:please\s+)?create\s+(?:an?\s+)?(?:(?:notice|announcement) draft|draft (?:notice|announcement))(?=,|\.?$)/i
function noticeDraftMatches(request: TaskRequest, input: Record<string, unknown>) {
  const settings = noticeSettings(request)
  if (
    !settings ||
    !request.create ||
    !createDraft.test(request.text) ||
    !notice.test(request.text) ||
    !/草稿|draft/i.test(request.text) ||
    !noticeFields(request, input, 'create') ||
    input['publishNow'] === true
  ) {
    return false
  }
  const roles = idList.safeParse(input['targetRoleIds'] ?? []).data
  const departments = idList.safeParse(input['targetDepartmentIds'] ?? []).data
  return (
    (input['targetScope'] ?? 'all') === settings.targetScope &&
    (input['noticeType'] ?? 'announcement') === settings.noticeType &&
    (input['isPinned'] ?? false) === settings.isPinned &&
    sameTarget(roles?.map((id) => id.toLowerCase()).toSorted(), settings.targetRoleIds) &&
    sameTarget(departments?.map((id) => id.toLowerCase()).toSorted(), settings.targetDepartmentIds)
  )
}

function paramTarget(request: TaskRequest) {
  const { fields, text, ids } = request
  if (
    !/参数|\b(?:sys\.|params?\b)/i.test(text) ||
    notice.test(text) ||
    dict.test(text) ||
    ambiguousScope.test(text) ||
    Object.keys(fields).some((name) => !['value', 'description', 'key'].includes(name)) ||
    /工单|资料|用户|角色|部门|审批|导出|\b(?:user|role|department|ticket|export)\b/i.test(text)
  ) {
    return
  }
  const keys = [...new Set(text.match(/\b[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+\b/gi))]
  if (fields.key?.mode === 'exact') {
    keys.push(fields.key.value)
  }
  if (keys.length + ids.length !== 1 || (!fields.value && !fields.description)) {
    return
  }
  return {
    ...(keys.length ? { key: keys[0]! } : { id: ids[0]! }),
    ...(fields.value?.mode === 'exact' && { value: fields.value.value }),
    ...(fields.description?.mode === 'exact' && { description: fields.description.value }),
  }
}

// 页面能力只核对原目标编码或公告草稿操作规范。先剥离明确支持的核对语句，
// 其余制度、具名原件、审批或资格条件均须澄清。传入的是已排除表单值的指令。
export function formCondition(text: string, target?: 'dict' | 'notice') {
  if (!target && !prefill.test(text)) {
    return null
  }
  const topics = new Set<'dict' | 'notice'>()
  const rest = text.replace(
    /(?:核对|核验|核实|验证|复核|查阅|先查|确认|根据|按(?:照)?|依照|依据|参照|参考|\b(?:check|verify|review)\s+(?:the\s+)?)\s*(?:(?:当前|适用|现行|相关)的?)?(?:(?<dict>(?:字典(?:类型)?)?编码)|(?<notice>公告(?:草稿)?(?:创建|操作)?))?(?:规范|规则|制度|手册|文档|资料|政策|规定|条款|\b(?:policy|policies|rules?|documents?|guidelines?|standards?|documentation)\b)/giu,
    (_, dict: string | undefined, notice: string | undefined) => {
      if (dict) {
        topics.add('dict')
      }
      if (notice) {
        topics.add('notice')
      }
      return ''
    },
  )
  const kind = target ?? (notice.test(rest) ? 'notice' : 'dict')
  if (
    topics.has(kind === 'dict' ? 'notice' : 'dict') ||
    /审批|批准|资格|授权|许可|同意|签字|签批|审核|放行|前提|除非|满足|符合|才能|方可|(?:如果|若|只有)(?!没(?:有)?|查不到|找不到|未找到|不存在|缺失)|制度|规范|规定|法规|规则|手册|政策|资料|文档|条款|守则|条例|办法|指南|(?:按(?:照)?|依据|根据|依照|参照|核对|查阅)\s*[《□]|\b(?:approv\w*|eligible|eligibility|permission|consent|unless|policy|policies|rules?|documents?|guidelines?|standards?)\b/iu.test(
      rest,
    )
  ) {
    return 'condition'
  }
  return rest !== text ? 'document' : null
}

export function matchesPageForm(
  intent: string,
  pathname: string | undefined,
  value: unknown,
  pending: boolean,
  source?: string,
) {
  const request = parseTaskRequest(intent)
  const input = z.record(z.string(), z.unknown()).safeParse(value).data
  const { text, fields } = request
  if (
    !input ||
    request.invalidFields ||
    request.ids.length ||
    request.informational ||
    (request.cancelled && !(pending && request.formReply))
  ) {
    return false
  }
  switch (pathname) {
    case undefined:
      return false
    case '/system/notices': {
      if (
        formCondition(text, 'notice') === 'condition' ||
        (source && formCondition(parseTaskRequest(source).text, 'notice') === 'condition')
      ) {
        return false
      }
      const followup = pending && request.formReply && (!!fields.title || !!fields.content)
      if (!followup && (!request.previewOnly || !notice.test(text))) {
        return false
      }
      if (
        dict.test(text) ||
        /参数|角色|部门|置顶|用户管理|受众|范围|适用对象|接收人|收件人|面向|针对|指定|发给|给(?!我|本人)/.test(
          text,
        )
      ) {
        return false
      }
      if (input['ask'] === true) {
        return Object.keys(input).length === 1 && !followup && (!fields.title || !fields.content)
      }
      if (Object.keys(input).some((name) => name !== 'title' && name !== 'content')) {
        return false
      }
      if (followup) {
        const original = source ? parseTaskRequest(source) : undefined
        const prior =
          original?.previewOnly && !original.invalidFields && notice.test(original.text)
            ? original.fields
            : {}
        const merged = { ...prior, ...fields }
        return (
          merged.title?.mode === 'exact' &&
          merged.content?.mode === 'exact' &&
          noticeFields({ ...request, fields: merged }, input, 'edit')
        )
      }
      return noticeFields(request, input, 'prefill')
    }
    case '/system/params':
      return (
        request.previewOnly &&
        !notice.test(text) &&
        !dict.test(text) &&
        sameTarget(input, paramTarget(request))
      )
    default:
      return false
  }
}

// 这里只决定用户授权了哪些页面动作。实际筛选还要由页面协议核对历史来源、原状态和可见页。
export function requestedPageAction(
  intent: string,
  name: string,
  value: unknown,
  current: string | null,
  getTitle: (pathname: string) => string | undefined,
) {
  const input = z.record(z.string(), z.unknown()).safeParse(value).data
  const pathname = input?.['pathname']
  if (!input || typeof pathname !== 'string') {
    return
  }
  const title = getTitle(pathname)
  if (!title) {
    return
  }
  const { raw, text, command, cancelled, previewOnly, noFilter, noJump, readOnly, invalidFields } =
    parseTaskRequest(intent)
  if (command) {
    return command.name === name && sameTarget(command.args, input) ? input : undefined
  }
  if (
    cancelled ||
    previewOnly ||
    readOnly ||
    invalidFields ||
    instruction.test(text) ||
    /如何|怎么|为什么|哪些|是否|能否|可否|[吗呢]|\b(?:how|why|can i)\b/i.test(text) ||
    (noJump && current !== pathname)
  ) {
    return
  }
  const parts = text.split(',').filter((part) => !negative.test(part))
  const positive = parts.join(',')
  const named =
    positive.includes(title) ||
    positive.includes(pathname) ||
    (pathname === '/dashboard' && /工作台|看板|首页/.test(positive))
  const filter =
    /筛选|筛出|筛(?:启用|停用)|过滤|放到|应用到|显示在|清除|清空|重置|\bfilter\b/i.test(positive)
  if (name === 'openPage') {
    return named &&
      !noJump &&
      !filter &&
      /打开|前往|跳转|切换|切到|进入|去|带我到|\b(?:open|go to)\b/i.test(positive)
      ? input
      : undefined
  }
  if (noFilter) {
    return
  }
  const scope = input['scope'] ?? 'current'
  const all =
    /(?:所有|全部|全体)(?:我|允许|有权|可以|能|的|看|可见|权限|查看|用户|账号|成员|范围|人)/.test(
      positive,
    )
  const local = /(?:当前|现有|原有|本|这个|现在|原来)(?:的)?(?:范围|列表|页|部门|筛选|条件)/.test(
    positive,
  )
  if (input['source'] === 'pending') {
    // 未选择范围、改问说明或同时选择两个范围，均要保留原指针。
    if (all === local || question.test(text) || negative.test(text) || ambiguousScope.test(text)) {
      return
    }
    return scope === (all ? 'all' : 'current') ? input : undefined
  }
  if (
    !filter ||
    (!named &&
      (/(?:用户|角色|字典|参数|公告)管理/.test(positive) || (local && current !== pathname)))
  ) {
    return
  }
  const clearAll = /(?:清除|清空|重置)(?:全部|所有|一切)(?:筛选)?条件/.test(positive)
  if (scope === 'all' && ((!clearAll && !all) || local)) {
    return
  }
  const clear = input['clear']
  if (Array.isArray(clear) && !clearAll) {
    const clears = parts.filter((part) => /清除|清空|重置/.test(part)).join()
    if (
      clear.some((field) =>
        field === 'status' ? !/状态/.test(clears) : !/关键[字词]/.test(clears),
      )
    ) {
      return
    }
  }
  const set = z.record(z.string(), z.unknown()).safeParse(input['set']).data
  const active = /启用|已启动|正常账号|\bactive\b/i.test(positive)
  const disabled = /停用|禁用|\bdisabled\b/i.test(positive)
  if (active && disabled) {
    return
  }
  const status = active ? 'active' : disabled ? 'disabled' : undefined
  const keyword = /关键[字词]\s*(?:为|是|等于|[=:：])?\s*([^,，。；;]+)/u.exec(raw)?.[1]?.trim()
  if (!status && !keyword && !clear && set) {
    // 缺少显式条件的“从页面中筛选”只允许精确复用最新的已核实查询。
    return { ...input, source: 'previous' }
  }
  if (set?.['status'] !== status || set?.['keyword'] !== (keyword && literal(keyword))) {
    return
  }
  if (pathname !== current && !named) {
    return
  }
  return input
}

export function matchesDisableSelection(intent: string) {
  const { action, text, ids } = parseTaskRequest(intent)
  const rest = text.replace(
    /请|麻烦|帮我|申请|发起|提交|把|将|全部|所有|跨页|当前|所选|已经|已|选中|勾选|的|账号|帐号|账户|用户|成员|批量|停用|禁用|交给|由|另一人|他人|复核|审批|确认|批准|通过|后|再|[,\s]/g,
    '',
  )
  return (
    action &&
    !ids.length &&
    /勾选|所选|选中|已选/.test(text) &&
    userDisabled.test(text) &&
    !userActive.test(text) &&
    !ambiguousScope.test(text) &&
    !rest
  )
}

export function matchesDepartmentSelection(intent: string, department: string) {
  const { text, ids, cancelled, informational, readOnly } = parseTaskRequest(intent)
  if (
    ids.length ||
    cancelled ||
    readOnly ||
    (informational && !/^筛选并(?:选中|勾选|全选)/.test(text)) ||
    ambiguousScope.test(text) ||
    userActive.test(text)
  ) {
    return false
  }
  const target =
    /^(?:(?:请|帮我|麻烦|把|将|筛选并|筛选后|先|再|全选|勾选|选中|所有|全部|部门)\s*)+(.+?)(?:的)?(?:全部|所有)?(?:已)?(?:禁用|停用)(?:的)?(?:用户|账号|帐号|账户|成员)(?:全部|全都)?(?:勾选|选中|全选)?$/u.exec(
      text,
    )
  return (
    /全选|(?:全部|所有|全都).*(?:勾选|选中)|(?:勾选|选中).*(?:全部|所有)/.test(text) &&
    target?.[1]?.trim() === department
  )
}

export function matchesWriteTarget(name: string, value: unknown, intent: string) {
  const request = parseTaskRequest(intent)
  if (request.command) {
    return request.command.name === name && sameTarget(request.command.args, value)
  }
  const input = z.record(z.string(), z.unknown()).safeParse(value).data
  if (
    !input ||
    !request.action ||
    request.invalidFields ||
    request.cancelled ||
    request.previewOnly
  ) {
    return false
  }
  switch (name) {
    case 'createNoticeDraft':
      return noticeDraftMatches(request, input)
    case 'setUserStatus': {
      const target = statusTarget(request)
      return (
        target?.ids.length === 1 && sameTarget(input, { id: target.ids[0], status: target.status })
      )
    }
    case 'updateSystemParam':
      return request.editing && sameTarget(input, paramTarget(request))
    case 'upsertDictItem': {
      const target = itemTarget(request)
      if (target) {
        return sameTarget(input, {
          dictTypeId: target.code,
          label: target.label,
          value: target.value,
        })
      }
      const { fields, ids } = request
      return (
        request.editing &&
        ids.length === 1 &&
        /(?:字典项|\bdictionary item)\s*(?:编号|id)?\s*[:=]?\s*$/i.test(
          request.text.toLowerCase().split(ids[0]!)[0]!,
        ) &&
        !ambiguousScope.test(request.text) &&
        Object.keys(fields).every((name) => name === 'label' || name === 'value') &&
        (fields.label?.mode === 'exact' || fields.value?.mode === 'exact') &&
        sameTarget(input, {
          id: ids[0],
          ...(fields.label?.mode === 'exact' && { label: fields.label.value }),
          ...(fields.value?.mode === 'exact' && { value: fields.value.value }),
        })
      )
    }
    case 'createExportJob': {
      const users = userExportTarget(request)
      if (users) {
        return sameTarget({ format: 'csv', filters: {}, ...input }, users)
      }
      const scope = exportTarget(request)
      const filters = scope && {
        status: scope.status,
        ...(scope.keyword && { keyword: scope.keyword }),
      }
      return (
        !!scope &&
        sameTarget({ format: 'csv', ...input }, { jobType: 'dicts', format: scope.format, filters })
      )
    }
    default:
      return false
  }
}

export function matchesChange(
  change: ProposedChange,
  request: TaskRequest,
  suppliedIds: readonly string[],
  approvals: boolean,
) {
  if (
    !request.action ||
    request.command ||
    request.invalidFields ||
    request.cancelled ||
    request.previewOnly
  ) {
    return false
  }
  const ids = new Set(suppliedIds.map((id) => id.toLowerCase()))
  switch (change.kind) {
    case 'disable': {
      const target = statusTarget(request)
      return (
        approvals &&
        target?.status === 'disabled' &&
        ids.size === change.ids.length &&
        sameTarget(change.ids.map((id) => id.toLowerCase()).toSorted(), target.ids) &&
        target.ids.every((id) => ids.has(id))
      )
    }
    case 'notice':
      return (
        request.editing &&
        notice.test(request.text) &&
        statusTargetId(request, 'getNoticeStatus') === change.id.toLowerCase() &&
        ids.size === 1 &&
        ids.has(change.id.toLowerCase()) &&
        !/角色|部门|受众|置顶|范围|类型|发布|撤回/.test(request.text) &&
        noticeFields(request, change, 'edit')
      )
    case 'item': {
      const target = itemTarget(request)
      return (
        !!target &&
        target.code === change.code &&
        target.label === change.label &&
        target.value === change.value
      )
    }
    case 'export': {
      const target = exportTarget(request)
      return (
        target?.format === 'csv' &&
        target.status === change.status &&
        target.keyword === change.keyword
      )
    }
  }
}

// 指纹只使用用户给出的目标，不让模型的文案、字段次序和生成内容决定幂等键。
export function normalizedGoal(request: TaskRequest) {
  if (request.cancelled) {
    return
  }
  if (request.command) {
    if (!request.action) {
      return
    }
    const { name, args } = request.command
    switch (name) {
      case 'createNoticeDraft': {
        const roles = idList.safeParse(args['targetRoleIds'] ?? []).data
        const departments = idList.safeParse(args['targetDepartmentIds'] ?? []).data
        if (
          !roles ||
          !departments ||
          typeof args['title'] !== 'string' ||
          typeof args['content'] !== 'string'
        ) {
          return request.command
        }
        const settings = {
          targetScope: args['targetScope'] ?? 'all',
          targetRoleIds: roles.map((id) => id.toLowerCase()).toSorted(),
          targetDepartmentIds: departments.map((id) => id.toLowerCase()).toSorted(),
          isPinned: args['isPinned'] ?? false,
          noticeType: args['noticeType'] ?? 'announcement',
        }
        return {
          kind: name,
          ids: [...settings.targetRoleIds, ...settings.targetDepartmentIds].toSorted(),
          fields: {
            title: { mode: 'exact', value: args['title'] },
            content: { mode: 'exact', value: args['content'] },
          },
          settings,
        }
      }
      case 'setUserStatus':
        if (typeof args['id'] === 'string' && typeof args['status'] === 'string') {
          return { kind: 'status', ids: [args['id'].toLowerCase()], status: args['status'] }
        }
        return request.command
      case 'updateSystemParam':
        return { kind: 'param', ...args }
      case 'createExportJob': {
        if (args['jobType'] === 'users') {
          return { kind: name, format: 'csv', filters: {}, ...args }
        }
        const filters = z
          .strictObject({ status: z.enum(['active', 'disabled']), keyword: z.string().optional() })
          .safeParse(args['filters']).data
        const format = args['format'] ?? 'csv'
        return args['jobType'] === 'dicts' && (format === 'csv' || format === 'xlsx') && filters
          ? {
              kind: 'export',
              status: filters.status,
              keyword: filters.keyword ?? '',
              ...(format === 'xlsx' && { format }),
            }
          : request.command
      }
      default:
        return request.command
    }
  }
  const { text, fields, ids } = request
  if (request.previewOnly) {
    return { kind: 'form', text, fields }
  }
  if (!request.action) {
    return
  }
  const users = userExportTarget(request)
  if (users) {
    return { kind: 'createExportJob', ...users }
  }
  const scope = exportTarget(request)
  if (scope) {
    const { format, ...selection } = scope
    return { kind: 'export', ...selection, ...(format === 'xlsx' && { format }) }
  }
  if (notice.test(text)) {
    const kind = request.create ? 'createNoticeDraft' : 'notice'
    const settings = noticeSettings(request)
    const topic =
      !fields.title &&
      !fields.content &&
      /(?:关于|主题为|围绕)(.+?)(?:的?公告|，|$)/u.exec(request.raw)?.[1]?.trim()
    return {
      kind,
      ids: ids.toSorted(),
      fields,
      ...(settings && { settings }),
      ...(topic && { topic }),
    }
  }
  const param = paramTarget(request)
  if (param) {
    return { kind: 'param', ...param }
  }
  const item = itemTarget(request)
  if (item) {
    return { kind: 'item', ...item }
  }
  const status = statusTarget(request)
  if (status) {
    return { kind: 'status', ...status }
  }
  // 未能表示成受支持操作的指令也应使旧目标失效，但不会由此获得执行资格。
  return { kind: 'other', text, fields }
}
