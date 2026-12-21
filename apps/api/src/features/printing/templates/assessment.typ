#let d = json("data.json")
#let ink = rgb("163447")
#let accent = rgb("08776d")
#let grey = rgb("556b7b")
#let warm = rgb("a54d13")
#let pale = rgb("edf5f6")
#set document(title: "学习体验量表结果")
#set text(font: "Noto Sans CJK SC", lang: "zh", size: 11pt, fill: ink)
#set par(leading: 8pt, justify: true)
#set page(paper: "a4", margin: (x: 19mm, y: 21mm),
  footer: context block(width: 100%, stroke: (top: .6pt + rgb("c2d7d8")), inset: (top: 6pt))[
    #text(size: 9pt, fill: grey)[学习体验量表　 /　模拟数据 #h(1fr) #counter(page).display("1 / 1", both: true)]
  ])
#show heading: it => block(sticky: true, above: 21pt, below: 12pt,
  text(size: if it.level == 1 { 23pt } else { 14pt }, fill: if it.level == 1 { ink } else { accent }, it.body))
#text(size: 10pt, fill: accent)[两次自评对照 #h(1fr) #d.period]
= 学习体验量表结果
本次得分最高的是目标规划。与上次相比，目标规划和知识应用各提高了 8 分。资料检索和协作交流的分数略有下降。
#v(6pt)
#block(width: 100%, radius: 5pt, fill: pale, inset: (x: 14pt, y: 10pt))[
  #set text(size: 10pt)
  #let widths = (61pt, 1fr, 40pt, 40pt)
  #grid(columns: widths, align: (left, center, right, right),
    [维度], [分值范围  0 – 100], text(fill: accent)[本次], text(fill: warm)[上次])
  #v(3pt)
  #let list(key, color) = grid(rows: (35pt,) * 5, align: horizon,
    ..d.dimensions.map(r => text(fill: color, str(r.at(key)))))
  #grid(columns: widths, align: (left, center, right, right), list("title", ink),
    image("assets/scores.svg", width: 100%, height: 175pt, fit: "stretch", alt: d.alt),
    list("current", accent), list("previous", warm))
]
#text(size: 9.5pt, fill: grey)[横条长度表示本次得分，竖线标记上次得分。详细题目见第 #context counter(page).at(<items>).first() 页。]
== 从计划到应用
#d.sections.first().observation
== 下一次练习
#d.sections.first().experiment
#pagebreak()
#text(size: 10pt, fill: accent)[自评记录 #h(1fr) #d.period]
= 题目明细 <items>
每个维度包含两道题。示例取两题的平均分作为维度得分，变化值为本次减去上次的分数。
#v(7pt)
#table(
  columns: (13mm, 25mm, 1fr, 16mm, 16mm, 16mm),
  align: (left, left, left, right, right, right),
  stroke: none, inset: (x: 5pt, y: 11pt),
  fill: (_, y) => if y == 0 { ink } else if calc.even(y) { pale },
  table.header(..("序号", "维度", "题目", "上次", "本次", "变化").map(h => text(size: 10pt, fill: white, h))),
  ..d.rows.map(r => {
    let delta = r.current - r.previous
    (r.id, r.title, r.question, str(r.previous), str(r.current),
      text(fill: if delta < 0 { warm } else { accent }, if delta > 0 { "+" + str(delta) } else { str(delta) }))
  }).flatten().map(c => text(size: 10pt, c)),
)
== 阅读说明
分数只描述这两次自评。任务难度、可用时间和学习环境都会影响自评结果。所有题目和分数均为虚构，仅供排版演示。
