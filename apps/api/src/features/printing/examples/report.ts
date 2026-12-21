const dimensions = [
  {
    title: '目标规划',
    questions: ['把本周目标拆成当天能完成的任务', '提前写下判断任务完成的标准'],
    previous: 76,
    current: 84,
    observation:
      '第一周的计划写着“读完一章”。到第八周，记录里出现了更具体的任务，例如“画一张示意图，用图解释两个概念的关系”。从阅读量转向可检查的作品，学习者更容易看出哪些地方还说不清。',
    experiment:
      '在开始练习前写下两个验收条件，留一个给自己核对，另一个请同伴检查。例如，能否在没有资料的情况下说明步骤，换一种题目以后是否还会使用同样的方法。',
  },
  {
    title: '资料检索',
    questions: ['选择与问题直接相关的资料', '核实资料来源、版本和发布日期'],
    previous: 81,
    current: 78,
    observation:
      '比较两次检索记录可以发现，后一次的问题需要同时考虑不同版本的说明。笔记里保留了结论，却没有记录适用的版本。再次查阅时，需要重新判断哪些段落仍然有效。',
    experiment:
      '下一次摘录时，把文档名称、更新时间和使用条件放在摘录旁边。两份资料互相矛盾时，先确认它们回答的是同一个问题，再查原始发布者的说明。',
  },
  {
    title: '知识应用',
    questions: ['用自己的话解释一个概念', '把已学方法应用到新的情境中'],
    previous: 63,
    current: 71,
    observation:
      '练习记录里有两道结构相似的题目。第一道标出了所有条件，第二道需要从长段文字里区分必要条件和背景信息。学习者在第二次练习时先圈出了决定解法的条件，再写出理由。',
    experiment:
      '准备一组只改变一个条件的问题。先预测原来的方法还能不能用，再实际解题。预测与结果不一致的地方适合用来设计下一组练习。',
  },
  {
    title: '协作交流',
    questions: ['向同伴说明自己采用的解法', '听完解释后提出具体的问题'],
    previous: 66,
    current: 65,
    observation:
      '小组讨论中，主动说明思路的次数增加了，但听完同伴的解释后很少追问细节。本次两道题的变化方向不同，单看平均分会漏掉这一点。讨论记录可以和题目明细放在一起阅读。',
    experiment:
      '轮流担任讲解者和提问者。讲解者需要说明为什么选择这个步骤，提问者先复述自己听到的理由，然后提出一个能检验理由的问题。',
  },
  {
    title: '复盘调整',
    questions: ['记录练习中出现的错误', '依据错误调整下一次练习的内容'],
    previous: 47,
    current: 52,
    observation:
      '前几周的错题记录大多停在订正答案。后来的记录开始标明错误发生在哪一步，也出现了为下一次练习选择相似题目的计划。执行记录仍然不够完整，暂时无法判断这些安排是否有持续效果。',
    experiment:
      '给每次练习留出最后五分钟。挑出一道值得重做的题目，用一句话写下错误出现的条件。两天以后换一道相似的问题，检查当时的解释是否仍然适用。',
  },
]

// 图中只写数值坐标，标签、两次分数及替代文字交给 Typst 渲染。
function chart() {
  const bars = dimensions
    .map(({ current, previous }, i) => {
      const top = 48 * i
      return `<rect x="0" y="${top + 14}" width="400" height="20" rx="4" fill="#dbe8ec"/>
      <rect x="0" y="${top + 14}" width="${4 * current}" height="20" rx="4" fill="#08776d"/>
      <path d="M${4 * previous} ${top + 8}v32" stroke="#bb5a16" stroke-width="4"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="240" viewBox="0 0 400 240">${bars}</svg>`
}

export function learningReport(long: boolean, appendix = long) {
  const sections = appendix ? dimensions : dimensions.slice(0, long ? 3 : 1)
  const rows = dimensions.flatMap(({ title, questions, previous, current }, i) =>
    questions.map((question, j) => ({
      id: String(2 * i + j + 1).padStart(2, '0'),
      title,
      question,
      previous: previous + (j ? -3 : 3),
      current: current + (j ? -5 : 5),
    })),
  )
  const log = appendix
    ? Array.from({ length: 8 }, (_, i) =>
        rows.map((row) => ({
          code: `W${i + 1}-${row.id}`,
          title: row.title,
          question: row.question,
          score: Math.round(row.previous + ((row.current - row.previous) * i) / 7),
        })),
      ).flat()
    : []
  return {
    templateName: long ? 'report' : 'assessment',
    data: {
      period: '2026-10-12  至  2026-11-30',
      dimensions: dimensions.map(({ title, previous, current }) => ({ title, previous, current })),
      alt: dimensions.map((d) => `${d.title}由${d.previous}分到${d.current}分`).join('，'),
      sections,
      rows,
      log,
    },
    assets: { 'scores.svg': chart() },
  }
}
