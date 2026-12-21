#let d = json("data.json")
#let ink = rgb("172f48")
#let muted = rgb("516779")
#let teal = rgb("036b64")
#let line = 0.5pt + rgb("d6e1e6")
#let status(value) = if value == "active" {
  text(fill: teal, "启用")
} else {
  text(fill: rgb("9b4a19"), "停用")
}
// 连续字母、数字也能在列内换行，不添加可见连字符。
#let wrap(s) = s.replace(regex("[^\\p{Han}\\s]{17,}"), m =>
  m.text.clusters().chunks(16).map(part => part.join()).join("\u{200b}")
)

#set document(title: "字典项清单 · " + d.name)
#set text(font: "Noto Sans CJK SC", size: 10pt, fill: ink, lang: "zh", hyphenate: false)
#set page(
  paper: "a4",
  margin: (x: 18mm, top: 21mm, bottom: 23mm),
  header: block(width: 100%, stroke: (bottom: line), inset: (bottom: 5pt), text(size: 8pt, fill: muted)[
    字典管理 #h(1fr) #wrap(d.code)
  ]),
  footer: context block(width: 100%, stroke: (top: line), inset: (top: 6pt), text(size: 9pt, fill: muted)[
    字典项清单 · 共 #d.items.len() 项（含停用项） #h(1fr) 第 #counter(page).display("1 / 1", both: true) 页
  ]),
)
#set par(leading: 5pt, spacing: 4pt)
#text(size: 10pt, fill: teal)[字典项清单]
#linebreak()
#v(2pt)
#text(size: 19pt, wrap(d.name))
#v(6pt)
#text(fill: muted)[字典状态　#status(d.status) #h(1fr) 全部字典项　#d.items.len() 项]
#v(10pt)
#table(
  columns: (14mm, 1fr, 1.25fr, 22mm),
  align: (center, left, left, center),
  stroke: (rest: none, bottom: line),
  inset: (x: 7pt, y: 6pt),
  fill: (_, y) => if y == 0 { rgb("e1f0ef") } else if calc.even(y) { rgb("f7fafb") },
  table.header([序号], [值], [标签], [状态]),
  ..d.items.enumerate().map(((i, item)) => (
    str(i + 1), wrap(item.value), wrap(item.label), status(item.status),
  )).flatten(),
)
#if d.items.len() == 0 {
  align(center, text(fill: muted, "暂无字典项"))
}
