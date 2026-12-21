#let d = json("data.json")
#let ink = rgb("202957")
#let accent = rgb("5845a8")
#let grey = rgb("586680")
#let pale = rgb("f1f3fb")
#set document(title: "学习实践观察报告")
#set text(font: "Noto Sans CJK SC", lang: "zh", size: 11pt, fill: ink)
#set page(paper: "a4", margin: (x: 22mm, top: 25mm, bottom: 23mm),
  header: block(width: 100%, inset: (bottom: 7pt), stroke: (bottom: .6pt + rgb("c8cbe3")))[
    #text(size: 9pt, fill: accent)[观察手记　 /　学习实践 #h(1fr) #d.period]
  ],
  footer: context text(size: 9pt, fill: grey)[模拟数据　 /　仅供示例 #h(1fr) #counter(page).display("1 / 1", both: true)])
#set par(justify: true, leading: 9pt)
#set heading(numbering: "1.1")
#show heading: it => block(sticky: true, above: if it.level == 1 { 24pt } else { 14pt }, below: 10pt)[
  #set text(size: if it.level == 1 { 19pt } else { 12pt }, fill: if it.level == 1 { ink } else { accent })
  #context counter(heading).display(it.numbering) #h(.4em) #it.body
]
#v(12mm)
#text(size: 12pt, fill: accent)[八周跟踪　 /　学习者自评与记录]
#v(6pt)
#text(size: 30pt)[学习实践观察报告]
#v(10pt)
#block(width: 100%, fill: pale, inset: 16pt, radius: 4pt)[
  本期围绕五个维度整理了两次自评和每周练习记录。目标规划与知识应用的变化最明显。建议结合具体任务阅读分数，再选择下一次练习要验证的问题。
]
#v(8mm)
#text(size: 16pt, fill: accent)[目录]
#outline(title: none, depth: 1)
#v(1fr)
#text(size: 10pt, fill: grey)[所有分数和记录均为演示数据。本报告展示从观察记录到练习建议的组织方式。]
#pagebreak()
= 自评概览 <overview>
同一组题目分别在第一周和第八周完成，满分 100 分。绿色横条为第八周得分，橙色竖线为第一周得分。不同任务的难度和用时可能变化，分数只用于描述两次记录的差异。
#figure(
  block(width: 100%, inset: 12pt, fill: rgb("f4f8f9"), radius: 4pt)[
    #set text(size: 10pt)
    #let cols = (61pt, 1fr, 46pt, 46pt)
    #grid(columns: cols, align: (left, center, right, right), [维度], [0 – 100 分], [第一周], [第八周])
    #let stack(key) = grid(rows: (34pt,) * 5, align: horizon, ..d.dimensions.map(r => str(r.at(key))))
    #grid(columns: cols, align: (left, center, right, right), stack("title"),
      image("assets/scores.svg", width: 100%, height: 170pt, fit: "stretch", alt: d.alt),
      stack("previous"), stack("current"))
  ],
  caption: [五个维度的两次自评得分],
) <scores>
== 怎样阅读记录
读图时可以先找到同一个维度的横条末端和竖线。末端在竖线右侧表示得分提高，在左侧表示得分下降。图表右侧列出了具体分数，黑白打印时可以直接比较数字。
#if d.log.len() > 0 [
  每一道题的每周得分见#ref(<appendix>)（第 #context counter(page).at(<appendix>).first() 页）。这些周记录按时间排序，可用于核对同一题目在不同时间的变化。
]
#for r in d.sections {
  heading(level: 1, r.title)
  [在 @scores 中，#r.title 的得分从 #r.previous 分变为 #r.current 分。]
  heading(level: 2, [练习记录])
  r.observation
  heading(level: 2, [下一步尝试])
  r.experiment
}
= 后续安排
从 @overview 的五个维度中选择一个最想改变的习惯，写下可以观察到的行为。下周复盘时，先看行为有没有发生，再判断练习安排是否需要调整。保留每次的练习条件，以便同下一次记录比较。
#if d.log.len() > 0 [
  #pagebreak()
  = 附录 · 每周练习记录 <appendix>
  编号由周次和题号组成。分数为模拟数据，题目与两次自评一一对应。
  #v(6pt)
  #set text(size: 10pt)
  #set table.cell(breakable: false)
  #table(
    columns: (24mm, 28mm, 1fr, 18mm), align: (left, left, left, right),
    stroke: none, inset: (x: 7pt, y: 8pt),
    fill: (_, y) => if y == 0 { ink } else if calc.even(y) { pale },
    table.header(..("记录编号", "维度", "题目", "得分").map(h => text(fill: white, h))),
    ..d.log.map(r => (r.code, r.title, r.question, str(r.score))).flatten(),
  )
]
