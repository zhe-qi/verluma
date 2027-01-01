import { parseTaskRequest } from './task-target.ts'

const references =
  /资料|文档|手册|制度|条款|政策|知识库|集合\s*[0-9a-f-]{36}|\b(?:documents?|polic(?:y|ies)|manuals?|knowledge base)\b/iu
const summary = /总结|综述|概[括述]|摘要|归纳|\bsummari[sz](?:e|ation)\b/iu
const aggregate =
  /(?:^|[，,])\s*(?:请|帮我|请帮我)?(?:统计|求和|合计|计数|总计)|(?:合计|求和|平均值?|计数|总计)[，,]\s*单位|\b(?:sum|average|count|statistics)\b/iu
const enumerate = /枚举|逐行|逐项列|去重|\benumerate\b/iu
const exhaustive =
  /全部|所有|无遗漏|无一遗漏|不遗漏|不漏|逐一|每(?:份|个|一)|全量|\b(?:all|every|entire|exhaustive)\b/iu

/** 原问决定不可省略的核查条件。引号内的命令、否定和改口沿用会话解析规则。 */
export function documentConstraints(intent: string) {
  const { text, cancelled, command } = parseTaskRequest(intent)
  const named = references.test(text) || /《[^》]+》/u.test(intent)
  const summarize = summary.test(text)
  const statistics = aggregate.test(text)
  const rows = enumerate.test(text)
  const all = exhaustive.test(text)
  const skip =
    cancelled ||
    (!!command && command.name !== 'queryDocuments') ||
    /(?:别|勿|不要|不用|不必|无需|禁止|算了|取消)\s*(?:再|去)?(?:查|搜|检索|读|核对|总结|统计|枚举)|\b(?:do not|don't|never)\s+(?:search|read|summari[sz]e|query)\b/iu.test(
      text,
    ) ||
    /^(?:你说的|解释|翻译|引用)?□+(?:是什么意思|是什么|什么意思|的含义)?$/u.test(text) ||
    (!named &&
      /集合.*(?:交集|并集|差集)|(?:如何|怎么|怎样)计算(?:平均|方差|中位|加权|两个集合)|\b(?:how to calculate|intersection of sets)\b/iu.test(
        text,
      ))
  const draft =
    !skip &&
    /申请|报销|\bapplication\b/iu.test(text) &&
    /(?:拟|草拟|写)(?:一段|一份|个|下)?(?:申请)?(?:理由|草稿|申请)|\bdraft\b/iu.test(text) &&
    !/(?:别|不要|不用|无需|不必)(?:再|帮我)?(?:拟|草拟|写)|\b(?:do not|don't) draft\b/iu.test(text)
  return { text, named, skip, summarize, statistics, rows, all, draft }
}

// 仅在缺少文档证据就无法答复时要求补查。其余问题仍可直接回答或由模型提议查手册。
export function requiresDocumentCheck(intent: string) {
  const { text, named, skip, summarize, statistics, rows } = documentConstraints(intent)
  if (
    skip ||
    /(?:怎么|如何)(?:写|编写|撰写|制作|创建|总结)|\bhow to (?:write|create|summari[sz]e)\b/iu.test(
      text,
    )
  ) {
    return false
  }
  return (
    named ||
    (statistics && /单位|位小数|销售额|营业额|营收|成交额/iu.test(text)) ||
    (rows && /去重|逐行/u.test(text)) ||
    (summarize && /报销|例外|豁免|申请条件|适用范围/u.test(text))
  )
}

export const applicationDraft =
  '申请理由草稿（未提交）\n\n因【事项及原因】，拟申请【申请内容】。相关凭证为【凭证或附件】，请审核。'

export function requestsApplicationDraft(intent: string) {
  return documentConstraints(intent).draft
}
